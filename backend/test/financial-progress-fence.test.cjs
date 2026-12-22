'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const policy=require('../legacy-order-policy');
const source=fs.readFileSync(process.env.DRIVER_HANDLER_FILE||'backend/lambda_driver_api_v2.js','utf8');
for(const name of ['startHeadingToStore','arriveAtStore','pickupOrder','startHeadingToCustomer','arriveAtCustomer'])test(name+' uses conditional financial progress and keeps both status fields aligned',async()=>{
 const start=source.indexOf('async function '+name+'('),end=source.indexOf('\nasync function ',start+20);let captured,fail=false;
 class UpdateCommand{constructor(input){this.input=input;}}
 const ctx={console:{log(){},error(){},warn(){}},require:n=>{if(n==='./driver-performance-progress')return {bindPerformanceProgress:async({operation})=>operation};assert.equal(n,'./legacy-order-policy');return policy;},GetCommand:class{},UpdateCommand,ORDERS_TABLE:'orders',getDriverInfo:async()=>null,getOrderById:async()=>({statusCode:200}),dynamodb:{async send(c){captured=c.input;if(fail)throw Object.assign(Error('race'),{name:'ConditionalCheckFailedException'});return {};}}};
 vm.runInNewContext(source.slice(start,end)+'\nthis.run='+name,ctx);assert.equal((await ctx.run('d','o',{})).statusCode,200);
 assert.match(captured.UpdateExpression,/orderStatus = :status/);assert.match(captured.ConditionExpression,/driverId = :driverId AND/);assert.match(captured.ConditionExpression,/attribute_not_exists\(financialOutcome\)/);assert.equal(captured.ExpressionAttributeValues[':lfSchema'],1);
 assert.equal(captured.ExpressionAttributeValues[':lfFundingSchema'],2);
 assert.equal(captured.ExpressionAttributeValues[':lfAllocationV2'],'ORDER_ALLOCATION_V2_DELIVERY_FUNDING');
 assert.match(captured.ConditionExpression,/financialAcceptance.paymentMethod=:lfCod/);
 assert.match(captured.ConditionExpression,/financialAcceptance.schemaVersion=:lfFundingSchema AND financialAcceptance.allocation.ruleVersion=:lfAllocationV2/);
 fail=true;assert.equal((await ctx.run('d','o',{})).statusCode,409);
});

test('full cash progress is enabled only for the configured model and exact accepted terms', t=>{
 const previous=process.env.FINANCIAL_SETTLEMENT_MODEL;
 t.after(()=>{
  if(previous===undefined)delete process.env.FINANCIAL_SETTLEMENT_MODEL;
  else process.env.FINANCIAL_SETTLEMENT_MODEL=previous;
 });
 delete process.env.FINANCIAL_SETTLEMENT_MODEL;
 assert.equal(policy.driverProgressFence('picked_up').values[':lfFullCashSchema'],undefined);
 process.env.FINANCIAL_SETTLEMENT_MODEL='FULL_CASH_AT_DELIVERY_V1';
 const {values,condition}=policy.driverProgressFence('picked_up');
 assert.equal(values[':lfFullCashSchema'],3);
 assert.equal(values[':lfFullCashRule'],'ORDER_ALLOCATION_V3_FULL_CASH');
 assert.match(condition,/financialAcceptance\.settlementModel=:lfFullCashModel AND financialAcceptance\.allocation\.ruleVersion=:lfFullCashRule/);
 assert.match(condition,/financialAcceptance\.allocation\.paymentMethod=:lfCod/);
});
