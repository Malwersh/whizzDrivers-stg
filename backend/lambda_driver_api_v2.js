const {cleanupFinishedOrder}=require('./order-live-cleanup');
const { registrationOptions, validateRegistration } = require('./registration-regions');
/**
 * Enhanced Driver API Lambda Function
 * Supports both phone and email registration
 * Handles profile status tracking and completion
 * 
 * Version: 2.1 - ✅ Fixed working hours timezone (Asia/Baghdad)
 * Date: 2025-11-29
 * 
 * Changes in v2.1:
 * - Fixed checkBusinessWorkingHours() to use Asia/Baghdad timezone instead of UTC
 * - Now correctly handles midnight-crossing hours (e.g., 22:00 - 02:00)
 * - Matches timezone logic with get-businesses-status Lambda
 */

const { isDriverApproved } = require('./driver_eligibility');

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, ScanCommand, QueryCommand, DeleteCommand, TransactWriteCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const h3 = require('h3-js');
const axios = require('axios');

const client = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });
const {driverRequestContext,driverLifecycleClient,beginDriverUpload}=require('./driver-lifecycle');
const rawDynamodb = DynamoDBDocumentClient.from(client);
const dynamodb = driverLifecycleClient(rawDynamodb);
const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });

const DRIVERS_TABLE = process.env.DRIVER_TABLE;
const DRIVER_LIVE_STATE_TABLE = process.env.DRIVER_LIVE_STATE_TABLE;
const ORDERS_TABLE = process.env.ORDERS_TABLE;
const WEBSOCKET_CONNECTIONS_TABLE = process.env.WEBSOCKET_CONNECTIONS_TABLE;
const REGIONS_TABLE = process.env.REGIONS_TABLE;
const REGION_INDEX_TABLE = process.env.REGION_INDEX_TABLE;
const REGION_NEIGHBORS_TABLE = process.env.REGION_NEIGHBORS_TABLE;
const DRIVER_PERFORMANCE_METRICS_TABLE = process.env.DRIVER_PERFORMANCE_METRICS_TABLE || 'WizzDriverPerformanceMetrics';
const DISPATCH_JOBS_TABLE = process.env.DISPATCH_JOBS_TABLE;
const H3_RESOLUTION = 9;  // نفس الدقة المستخدمة في تطبيق المستخدم

const DRIVER_DOCUMENTS_BUCKET = process.env.DRIVER_DOCUMENTS_BUCKET;

// 🏢 Order Service - Centralized order cancellation with Hold release
const ORDER_SERVICE_URL = process.env.ORDER_SERVICE_URL;

if (!DRIVERS_TABLE || !DRIVER_LIVE_STATE_TABLE || !ORDERS_TABLE) {
  throw new Error('Missing required env vars: DRIVER_TABLE, DRIVER_LIVE_STATE_TABLE, ORDERS_TABLE');
}

if (!WEBSOCKET_CONNECTIONS_TABLE || !REGIONS_TABLE || !REGION_INDEX_TABLE) {
  throw new Error('Missing required env vars: WEBSOCKET_CONNECTIONS_TABLE, REGIONS_TABLE, REGION_INDEX_TABLE');
}

if (!REGION_NEIGHBORS_TABLE) {
  throw new Error('Missing required env var: REGION_NEIGHBORS_TABLE');
}

if (!ORDER_SERVICE_URL) {
  throw new Error('Missing required env var: ORDER_SERVICE_URL');
}

/**
 * Call Order Service to cancel order with automatic Hold release
 * @param {string} orderId - Order ID to cancel
 * @param {string} canceledBy - Who cancelled: 'driver' | 'customer' | 'restaurant' | 'system'
 * @param {string} reason - Cancellation reason
 * @param {string} requestedBy - User ID making the request (for authorization)
 * @returns {Promise<object>} - { success, orderId, newStatus, holdReleased, message }
 */
async function callOrderService(orderId, canceledBy, reason, requestedBy) {
  try {
    console.log(`📞 Calling Order Service: orderId=${orderId}, canceledBy=${canceledBy}, requestedBy=${requestedBy}`);
    
    const response = await axios.post(`${ORDER_SERVICE_URL}/order/cancel`, {
      orderId,
      canceledBy,
      reason,
      requestedBy
    }, {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer '+await getServiceToken() },
      timeout: 10000
    });
    
    console.log('✅ Order Service response:', response.data);
    return response.data;
    
  } catch (error) {
    console.error('❌ Order Service error:', error.response?.data || error.message);
    
    // Extract useful error info
    const errorData = error.response?.data || {};
    const errorMessage = errorData.error?.message || errorData.message || error.message;
    
    throw new Error(`Order Service failed: ${errorMessage}`);
  }
}

/**
 * Call Order Service to UNASSIGN driver (order stays active, gets reassigned)
 * @param {string} orderId - Order ID to unassign
 * @param {string} driverId - Driver ID to unassign
 * @param {string} reason - Unassignment reason
 * @param {string} requestedBy - Driver ID making the request (for authorization)
 * @returns {Promise<object>} - { success, orderId, oldDriverId, newStatus: 'reassigning', holdReleased, waveOfferId, message }
 */
async function callOrderServiceUnassign(orderId, driverId, reason, requestedBy) {
  try {
    console.log(`📞 Calling Order Service UNASSIGN: orderId=${orderId}, driverId=${driverId}, requestedBy=${requestedBy}`);
    
    const response = await axios.post(`${ORDER_SERVICE_URL}/order/unassign`, {
      orderId,
      driverId,
      reason,
      requestedBy
    }, {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer '+await getServiceToken() },
      timeout: 10000
    });
    
    console.log('✅ Order Service Unassign response:', response.data);
    return response.data;
    
  } catch (error) {
    console.error('❌ Order Service Unassign error:', error.response?.data || error.message);
    
    // Extract useful error info
    const errorData = error.response?.data || {};
    const errorMessage = errorData.error?.message || errorData.message || error.message;
    
    throw new Error(`Order Service Unassign failed: ${errorMessage}`);
  }
}

/**
 * Get driver information for order updates
 * 🚗 Helper function to fetch driver details for enriching order data
 */
async function getDriverInfo(driverId) {
  try {
    const result = await dynamodb.send(new GetCommand({
      TableName: DRIVERS_TABLE,
      Key: { driverId }
    }));
    
    if (!result.Item) {
      console.log(`⚠️ Driver ${driverId} not found in database`);
      return null;
    }
    
    const driver = result.Item;
    return {
      driverName: driver.name || null,
      driverPhone: driver.phoneNumber || driver.phone || null,
      vehicleType: driver.vehicleType || null,
      vehiclePlate: driver.vehiclePlate || driver.vehicleInfo?.plateNumber || null
    };
  } catch (error) {
    console.error(`❌ Error fetching driver info for ${driverId}:`, error);
    return null;
  }
}

/**
 * Extract username from JWT token
 */
function extractUsernameFromToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    console.log('❌ No valid Authorization header found');
    return null;
  }
  
  try {
    const token = authHeader.substring(7); // Remove 'Bearer ' prefix
    const payload = token.split('.')[1]; // Get payload part of JWT
    const decoded = JSON.parse(Buffer.from(payload, 'base64').toString());
    
    console.log('🔍 JWT payload decoded:', JSON.stringify({
      sub: decoded.sub,
      username: decoded.username,
      'cognito:username': decoded['cognito:username']
    }, null, 2));
    
    const extractedUsername = decoded.sub || decoded.username || decoded['cognito:username'];
    console.log('🎯 Final extracted username:', extractedUsername);
    
    return extractedUsername;
  } catch (error) {
    console.error('❌ Failed to decode token:', error);
    return null;
  }
}

/**
 * Extract JWT claims object from Authorization header (no signature verification).
 * Used only as a fallback when API Gateway authorizer claims are not present.
 */
function extractClaimsFromToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  try {
    const token = authHeader.substring(7);
    const payload = token.split('.')[1];
    return JSON.parse(Buffer.from(payload, 'base64').toString());
  } catch (error) {
    console.error('❌ Failed to decode token claims:', error);
    return null;
  }
}

function extractBearerTokenFromEvent(event) {
  const authHeader = event.headers?.Authorization || event.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  return authHeader.substring(7);
}

async function getCognitoUserFromAccessToken(accessToken) {
  if (!accessToken) return null;

  try {
    const cognitoClient = new CognitoIdentityProviderClient({ region: 'us-east-1' });
    const response = await cognitoClient.send(new GetUserCommand({ AccessToken: accessToken }));

    const attributes = {};
    for (const item of response.UserAttributes || []) {
      if (item?.Name) attributes[item.Name] = item.Value;
    }

    return { username: response.Username, attributes };
  } catch (error) {
    console.error('❌ Cognito GetUser failed:', error?.message || error);
    return null;
  }
}

function getEventJwtClaims(event) {
  const authorizerClaims = event.requestContext?.authorizer?.jwt?.claims ||
                           event.requestContext?.authorizer?.claims;
  const authHeader = event.headers?.Authorization || event.headers?.authorization;
  const headerClaims = extractClaimsFromToken(authHeader);

  // Prefer authorizer values when present, but enrich from header claims.
  if (authorizerClaims && typeof authorizerClaims === 'object') {
    return {
      ...(headerClaims && typeof headerClaims === 'object' ? headerClaims : {}),
      ...authorizerClaims,
    };
  }

  return headerClaims;
}

function buildDriverIdFallbacks(claims) {
  const candidates = [
    claims?.['cognito:username'],
    claims?.username,
    claims?.preferred_username,
    claims?.email,
    claims?.phone_number,
    claims?.phoneNumber,
  ].filter(Boolean);

  // de-dupe while preserving order
  return [...new Set(candidates)];
}

function toNumber(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

// Normalize potentially mixed IQD/fils values to IQD.
function normalizeMoneyToIqd(rawAmount, referenceAmount = null) {
  const amount = toNumber(rawAmount, 0);
  if (amount <= 0) return 0;

  const reference = toNumber(referenceAmount, 0);
  if (reference > 0) {
    const ratio = amount / reference;
    if (ratio >= 900 && ratio <= 1100) {
      return amount / 1000;
    }
  }

  if (amount >= 100000 && amount % 1000 === 0) {
    return amount / 1000;
  }

  return amount;
}

function normalizeOrderPricingToIqd(order) {
  // This writer has a verified fixed scale. Never infer its unit from magnitude.
  if (order?.currency === 'IQD' && order?.createdBy === 'wizzuser_app' && order?.pricing) {
    return {
      goodsSubtotal: order.pricing.goodsSubtotal != null ? toNumber(order.pricing.goodsSubtotal) / 1000 : toNumber(order.subtotal),
      deliveryFee: order.pricing.deliveryFee != null ? toNumber(order.pricing.deliveryFee) / 1000 : toNumber(order.deliveryFee),
      tip: toNumber(order.pricing.tip) / 1000,
      total: order.pricing.total != null ? toNumber(order.pricing.total) / 1000 : toNumber(order.total ?? order.totalAmount),
    };
  }
  const rawOrderTotal = toNumber(order?.total ?? order?.totalAmount ?? 0, 0);

  const goodsSubtotal = normalizeMoneyToIqd(
    order?.pricing?.goodsSubtotal ?? order?.subtotal ?? 0,
    rawOrderTotal
  );
  const deliveryFee = normalizeMoneyToIqd(
    order?.pricing?.deliveryFee ?? order?.deliveryFee ?? 0,
    rawOrderTotal
  );
  const tip = normalizeMoneyToIqd(order?.pricing?.tip ?? 0, rawOrderTotal);

  let total = normalizeMoneyToIqd(order?.pricing?.total ?? rawOrderTotal, rawOrderTotal);
  if (total <= 0) {
    total = goodsSubtotal + deliveryFee + tip;
  }

  return {
    goodsSubtotal,
    deliveryFee,
    tip,
    total,
  };
}

async function getDriverProfileItem(driverId) {
  const result = await dynamodb.send(new GetCommand({
    TableName: DRIVERS_TABLE,
    Key: { driverId },
    ConsistentRead: true,
  }));
  return result.Item || null;
}

async function ensureProfileUnderPrimaryId(primaryDriverId, fallbackDriverIds, accessToken) {
  const primaryProfile = await getDriverProfileItem(primaryDriverId);
  if (primaryProfile) {
    return { driverId: primaryDriverId, profile: primaryProfile, migrated: false };
  }

  let effectiveFallbacks = Array.isArray(fallbackDriverIds) ? [...fallbackDriverIds] : [];

  // With AccessToken, the JWT payload usually only contains `sub`/`username` (no email/phone).
  // Always try to enrich from Cognito GetUser so we can migrate profiles keyed by email/phone.
  if (accessToken) {
    const cognitoUser = await getCognitoUserFromAccessToken(accessToken);
    if (cognitoUser) {
      const attrs = cognitoUser.attributes || {};
      const enriched = [
        cognitoUser.username,
        attrs.email,
        attrs.phone_number,
      ].filter(Boolean);

      effectiveFallbacks = [...new Set([...(effectiveFallbacks || []), ...enriched])];
      console.log('🧩 Enriched fallbacks from Cognito GetUser:', enriched);
    }
  }

  for (const fallbackId of effectiveFallbacks || []) {
    if (!fallbackId || fallbackId === primaryDriverId) continue;
    const fallbackProfile = await getDriverProfileItem(fallbackId);
    if (!fallbackProfile) continue;

    // Copy the record to the primary key so the rest of the system uses a single stable id.
    const now = new Date().toISOString();
    const migratedProfile = {
      ...fallbackProfile,
      driverId: primaryDriverId,
      migratedFromDriverId: fallbackId,
      migratedAt: now,
      updatedAt: now,
    };

    await dynamodb.send(new PutCommand({
      TableName: DRIVERS_TABLE,
      Item: migratedProfile,
    }));

    console.log('✅ Migrated driver profile key:', { from: fallbackId, to: primaryDriverId });
    return { driverId: primaryDriverId, profile: migratedProfile, migrated: true };
  }

  return { driverId: primaryDriverId, profile: null, migrated: false };
}

async function ensureProfileExists(primaryDriverId, fallbackDriverIds, accessToken) {
  const existing = await ensureProfileUnderPrimaryId(primaryDriverId, fallbackDriverIds, accessToken);
  if (existing.profile) return existing;

  const now = new Date().toISOString();
  const cognitoUser = await getCognitoUserFromAccessToken(accessToken);
  const attrs = cognitoUser?.attributes || {};

  const profile = {
    driverId: primaryDriverId,
    registrationMethod: 'unknown',
    phoneNumber: attrs.phone_number || null,
    email: attrs.email || null,
    status: 'PENDING_PROFILE',
    createdAt: now,
    updatedAt: now,
    verifiedAt: now,
    profileCompletedAt: null,
    name: null,
    city: null,
    vehicleType: null,
    licenseNumber: null,
    nationalId: null,
    drivingLicenseUrl: null,
    registrationPaperUrl: null,
    isActive: true,
    isOnline: false,
  };

  await dynamodb.send(new PutCommand({
    TableName: DRIVERS_TABLE,
    Item: profile,
  }));

  console.log('✅ Created skeleton driver profile:', { driverId: primaryDriverId });
  return { driverId: primaryDriverId, profile, migrated: false };
}

// ===================================================================
// 💰 WALLET SERVICE INTEGRATION - Hold Management
// ===================================================================

const crypto = require('crypto');
const { CognitoIdentityProviderClient, InitiateAuthCommand, GetUserCommand } = require('@aws-sdk/client-cognito-identity-provider');

function decodeJwtPayload(token) {
  try {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const payloadPart = parts[1];
    const padded = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(padded + '='.repeat((4 - (padded.length % 4)) % 4), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch (_) {
    return null;
  }
}

/**
 * Calculate SECRET_HASH for Cognito authentication
 * Required when CLIENT_SECRET is configured
 */
function calculateSecretHash(username, clientId, clientSecret) {
  return crypto
    .createHmac('SHA256', clientSecret)
    .update(username + clientId)
    .digest('base64');
}

/**
 * Get authentication token for Wallet Service using service pool credentials
 * This uses a dedicated service user in a separate Cognito pool
 */
async function getServiceToken() {
  try {
    const clientId = process.env.SERVICE_CLIENT_ID;
    const clientSecret = process.env.SERVICE_CLIENT_SECRET;
    const username = process.env.SERVICE_USERNAME;
    const password = process.env.SERVICE_PASSWORD;
    
    if (!clientId || !clientSecret || !username || !password) {
      throw new Error('Wallet service credentials not configured in environment variables');
    }
    
    const secretHash = calculateSecretHash(username, clientId, clientSecret);
    
    const cognitoClient = new CognitoIdentityProviderClient({ region: 'us-east-1' });
    
    const command = new InitiateAuthCommand({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: clientId,
      AuthParameters: {
        USERNAME: username,
        PASSWORD: password,
        SECRET_HASH: secretHash
      }
    });
    
    const response = await cognitoClient.send(command);
    
    if (!response.AuthenticationResult?.AccessToken) {
      throw new Error('Failed to get AccessToken from Cognito');
    }
    
    const accessToken = response.AuthenticationResult.AccessToken;
    const decoded = decodeJwtPayload(accessToken);
    console.log('✅ Service authentication successful');
    console.log('   - SERVICE_USERNAME:', username);
    console.log('   - SERVICE_CLIENT_ID:', clientId ? `${String(clientId).slice(0, 8)}…` : 'N/A');
    if (decoded) {
      console.log('   - token_use:', decoded.token_use);
      console.log('   - iss:', decoded.iss);
      console.log('   - exp:', decoded.exp);
      console.log('   - client_id:', decoded.client_id);
    }
    return accessToken;
    
  } catch (error) {
    console.error('❌ Error getting service token:', error);
    throw new Error(`Service authentication failed: ${error.message}`);
  }
}

/**
 * Create Hold on driver wallet via Wallet Service
 * @param {string} driverId - The driver ID (wallet owner)
 * @param {number} amount - Amount to hold (in IQD)
 * @param {string} orderId - Order ID for idempotency
 * @param {number} assignmentAttempt - Wave number for reassignment scenarios
 * @returns {Promise<{holdId: string, status: string, amount: number}>}
 */
async function createWalletHold(driverId, amount, orderId, assignmentAttempt, pinnedDispatchAttemptId) {
  try {
    console.log('💰 Creating wallet Hold:');
    console.log('   - Driver ID:', driverId);
    console.log('   - Amount:', amount, 'IQD');
    console.log('   - Order ID:', orderId);
    console.log('   - Assignment Attempt:', assignmentAttempt || 'N/A');
    
    // Get service authentication token
    const token = await getServiceToken();
    
    // Call Wallet Service API
    const walletServiceUrl = process.env.WALLET_SERVICE_URL;
    if (!walletServiceUrl) {
      throw new Error('WALLET_SERVICE_URL not configured');
    }

    const holdCreateUrl = `${walletServiceUrl}/wallet/hold/create`;
    console.log('📞 Calling Wallet Service:', holdCreateUrl);
    
    const response = await fetch(holdCreateUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        userId: driverId,
        amount: amount,
        orderId: orderId,
        assignmentAttempt: assignmentAttempt, // Wave number for unique idempotency
        reason: 'ORDER_ACCEPTANCE',
        metadata: {
          source: 'driver-api',
          timestamp: new Date().toISOString(),
          waveNumber: assignmentAttempt,
          ...(pinnedDispatchAttemptId?{pinnedDispatchAttemptId}:{})
        }
      })
    });
    
    const result = await response.json();
    
    if (!response.ok) {
      console.error('❌ Hold creation failed:', result);
      // API Gateway typically returns {"message":"Unauthorized"} when authorizer rejects token.
      if (response.status === 401 && (result?.message === 'Unauthorized' || result?.message === 'UNAUTHORIZED')) {
        throw new Error(
          'Unauthorized (Wallet Service authorizer rejected the service token). ' +
          'Check WALLET_SERVICE_URL + SERVICE_* credentials match the wallet-service environment.'
        );
      }
      throw new Error(result.message || 'Failed to create Hold on wallet');
    }
    
    // Wallet Service returns: { success: true, hold: { holdId, amount, status, ... }, message: "..." }
    console.log('✅ Hold created successfully - Full response:', JSON.stringify(result));
    
    // Extract hold data from response
    const holdData = result.hold || result;  // Fallback if structure changes
    console.log('   - holdId:', holdData.holdId);
    console.log('   - amount:', holdData.amount);
    console.log('   - status:', holdData.status);
    
    return {
      holdId: holdData.holdId,
      status: holdData.status,
      amount: holdData.amount
    };
    
  } catch (error) {
    console.error('❌ Error creating wallet Hold:', error);
    throw error;
  }
}

/**
 * Release Hold on driver wallet via Wallet Service
 * @param {string} holdId - The Hold ID to release
 * @param {string} reason - Reason for releasing (e.g., 'ORDER_CANCELLED_BY_USER')
 * @param {string} orderId - Order ID for idempotency
 * @returns {Promise<{success: boolean, message: string}>}
 */
async function releaseWalletHold(holdId, reason, orderId, sourceDriverId) {
  try {
    console.log('🔓 Releasing wallet Hold:');
    console.log('   - Hold ID:', holdId);
    console.log('   - Reason:', reason);
    console.log('   - Order ID:', orderId);
    
    if(reason==='WAVE_ACCEPT_FAILED'){
      const {Item:order}=await dynamodb.send(new GetCommand({TableName:ORDERS_TABLE,Key:{PK:`ORDER#${orderId}`,SK:'META'},ConsistentRead:true}));
      if(!order)throw new Error('ORDER_NOT_FOUND_FOR_RELEASE_REVIEW');
      if(order.driverId===sourceDriverId)throw new Error('ASSIGNMENT_CONFIRMED_RELEASE_REQUIRES_REVIEW');
      await dynamodb.send(new UpdateCommand({TableName:ORDERS_TABLE,Key:{PK:`ORDER#${orderId}`,SK:'META'},UpdateExpression:'SET walletReleaseIntents = if_not_exists(walletReleaseIntents, :empty)',ConditionExpression:'attribute_exists(PK)',ExpressionAttributeValues:{':empty':{}}}));
      await dynamodb.send(new UpdateCommand({TableName:ORDERS_TABLE,Key:{PK:`ORDER#${orderId}`,SK:'META'},UpdateExpression:'SET walletReleaseIntents.#hold = :intent',ConditionExpression:'#status = :status AND '+(order.driverId?'driverId = :driver':'attribute_not_exists(driverId)'),ExpressionAttributeNames:{'#hold':holdId,'#status':'status'},ExpressionAttributeValues:{':intent':{reason,requestedAt:new Date().toISOString()},':status':order.status,...(order.driverId?{':driver':order.driverId}:{})}}));
      // Worker releases with an atomic order snapshot guard, so a late successful assignment is not charged/refunded incorrectly.
      throw new Error('HOLD_RELEASE_QUEUED');
    }
    // Get service authentication token
    const token = await getServiceToken();
    
    // Call Wallet Service API
    const walletServiceUrl = process.env.WALLET_SERVICE_URL;
    if (!walletServiceUrl) {
      throw new Error('WALLET_SERVICE_URL not configured');
    }
    
    const url = `${walletServiceUrl}/wallet/hold/${holdId}/release`;
    console.log('📞 Calling Wallet Service:', url);

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        reason: reason,
        orderId: orderId,
        metadata: {
          source: 'driver-api',
          timestamp: new Date().toISOString()
        }
      })
    });
    
    const result = await response.json();
    
    if (!response.ok) {
      console.error('❌ Hold release failed:', result);
      throw new Error(result.message || 'Failed to release Hold');
    }
    
    console.log('✅ Hold released successfully:', JSON.stringify(result));
    
    return {
      success: true,
      message: result.message || 'Hold released successfully'
    };
    
  } catch (error) {
    console.error('❌ Error releasing wallet Hold:', error);
    throw error;
  }
}

/**
 * 💰 Capture wallet hold - when order is delivered
 * Similar to releaseWalletHold but CAPTURES money instead of releasing it
 */
async function captureWalletHold(holdId, actualAmount, reason, orderId) {
  try {
    console.log('💰 ========================================');
    console.log('💰 CAPTURING WALLET HOLD');
    console.log('💰 Hold ID:', holdId);
    console.log('💰 Actual Amount:', actualAmount);
    console.log('💰 Reason:', reason);
    console.log('💰 Order ID:', orderId);
    console.log('💰 ========================================');
    
    // Get service authentication token
    const token = await getServiceToken();
    
    // Call Wallet Service API
    const walletServiceUrl = process.env.WALLET_SERVICE_URL;
    if (!walletServiceUrl) {
      throw new Error('WALLET_SERVICE_URL not configured');
    }
    
    const url = `${walletServiceUrl}/wallet/hold/${holdId}/capture`;
    console.log('📞 Calling Wallet Service:', url);
    
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        actualAmount: actualAmount, // Can be partial (for tips/adjustments)
        reason: reason,
        metadata: {
          source: 'driver-api',
          orderId: orderId,
          timestamp: new Date().toISOString()
        }
      })
    });
    
    const result = await response.json();
    
    if (!response.ok) {
      console.error('❌ Wallet Service capture hold failed:', result);
      throw new Error(result.message || 'Failed to capture Hold');
    }
    
    console.log('✅ ========================================');
    console.log('✅ HOLD CAPTURED SUCCESSFULLY!');
    console.log('✅ Hold ID:', result.holdId);
    console.log('✅ Captured Amount:', result.capturedAmount);
    console.log('✅ Released Amount:', result.releasedAmount || 0); // Partial capture
    console.log('✅ Message:', result.message);
    console.log('✅ ========================================');
    
    return {
      success: true,
      holdId: result.holdId,
      capturedAmount: result.capturedAmount,
      releasedAmount: result.releasedAmount || 0,
      message: result.message || 'Hold captured successfully'
    };
    
  } catch (error) {
    console.error('❌ ========================================');
    console.error('❌ FAILED TO CAPTURE HOLD!');
    console.error('❌ Hold ID:', holdId);
    console.error('❌ Error:', error);
    console.error('❌ Error name:', error.name);
    console.error('❌ Error message:', error.message);
    console.error('❌ Stack:', error.stack);
    console.error('❌ ========================================');
    
    return {
      success: false,
      error: error.message
    };
  }
}

function buildQueryString(queryParams) {
  if (!queryParams || typeof queryParams !== 'object') return '';
  const entries = Object.entries(queryParams)
    .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return entries.length ? `?${entries.join('&')}` : '';
}

function getWalletPathFromRequestPath(path) {
  if (!path) return null;
  const idx = path.indexOf('/wallet');
  if (idx === -1) return null;
  return path.substring(idx);
}

async function proxyWalletRequest(event, httpMethod, walletPath, corsHeaders) {
  const walletServiceUrlRaw = process.env.WALLET_SERVICE_URL;
  const walletServiceUrl = walletServiceUrlRaw ? walletServiceUrlRaw.replace(/\/$/, '') : '';
  if (!walletServiceUrl) {
    return {
      statusCode: 503,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Wallet service not configured',
        message: 'WALLET_SERVICE_URL is not configured for this environment',
      }),
    };
  }

  const queryString = buildQueryString(event.queryStringParameters);
  const targetUrl = `${walletServiceUrl}${walletPath}${queryString}`;

  const inboundHeaders = event.headers || {};
  const authHeader = inboundHeaders.Authorization || inboundHeaders.authorization;

  const outboundHeaders = {
    'Content-Type': inboundHeaders['Content-Type'] || inboundHeaders['content-type'] || 'application/json',
  };

  if (authHeader) {
    outboundHeaders.Authorization = authHeader;
  }

  const idempotencyKey = inboundHeaders['X-Idempotency-Key'] || inboundHeaders['x-idempotency-key'];
  if (idempotencyKey) {
    outboundHeaders['X-Idempotency-Key'] = idempotencyKey;
  }

  const accept = inboundHeaders.Accept || inboundHeaders.accept;
  if (accept) {
    outboundHeaders.Accept = accept;
  }

  let body = event.body;
  if (event.isBase64Encoded && body) {
    try {
      body = Buffer.from(body, 'base64').toString('utf-8');
    } catch (e) {
      console.warn('⚠️ Failed to decode base64 wallet request body:', e);
    }
  }

  const fetchOptions = {
    method: httpMethod,
    headers: outboundHeaders,
  };

  if (httpMethod !== 'GET' && httpMethod !== 'HEAD' && body != null) {
    fetchOptions.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  console.log('💳 Proxying wallet request:', { walletPath, targetUrl, method: httpMethod });

  const response = await fetch(targetUrl, fetchOptions);
  const responseText = await response.text();

  return {
    statusCode: response.status,
    headers: corsHeaders,
    body: responseText || JSON.stringify({}),
  };
}

/**
 * Main Lambda handler
 */
exports.handler = event => driverRequestContext.run({}, async () => {
  const response = await handleRequest(event);
  if (typeof response?.body === 'string') {
    try {
      const privateFields = new Set(['financeRollout','financialSnapshot','commercialPricing','financialAcceptance']);
      response.body = JSON.stringify(JSON.parse(response.body), (key,value) => privateFields.has(key) ? undefined : value);
    } catch (_) { /* Preserve non-JSON responses. */ }
  }
  return response;
});
const handleRequest = async (event) => {
  console.log('📨 Driver API v2 - Request:', {path:event.path||event.rawPath,method:event.httpMethod||event.requestContext?.http?.method,requestId:event.requestContext?.requestId});

  const httpMethod = event.httpMethod || event.requestContext?.http?.method;
  const path = event.path || event.rawPath || '';
  
  // Try to get JWT claims from authorizer context first (if Cognito authorizer is enabled)
  // API Gateway V2 uses .jwt.claims, V1 uses .claims
  let jwtClaims = event.requestContext?.authorizer?.jwt?.claims || event.requestContext?.authorizer?.claims || null;
  const bearerToken = extractBearerTokenFromEvent(event);
  // This API has no default Gateway authorizer: decoding a JWT is insufficient.
  if (!jwtClaims && bearerToken) {
    const authenticatedUser = await getCognitoUserFromAccessToken(bearerToken);
    if (authenticatedUser) {
      jwtClaims = { ...authenticatedUser.attributes, username: authenticatedUser.username };
    }
  }


  if (jwtClaims && typeof jwtClaims === 'object') {
    console.log('🔍 JWT claims keys:', Object.keys(jwtClaims).slice(0, 50));
  } else {
    console.log('⚠️ No JWT claims object available');
  }

  // Primary stable driver identity is Cognito `sub`
  let cognitoUsername = jwtClaims?.sub;
  driverRequestContext.getStore().sub = cognitoUsername;
  const driverIdFallbacks = buildDriverIdFallbacks(jwtClaims);

  console.log('🧩 Driver identity:', {
    sub: jwtClaims?.sub,
    fallbackCount: driverIdFallbacks.length,
    fallbacks: driverIdFallbacks,
  });
  
  // CORS headers - Define FIRST before any usage
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Content-Type': 'application/json',
  };

  // Check if username is still missing (but allow public endpoints)
  const publicEndpoints = ['/driver/map-data'];
  const isPublicEndpoint = publicEndpoints.some(endpoint => path === endpoint || path.endsWith(endpoint));
  
  if (!cognitoUsername && !isPublicEndpoint) {
    console.error('❌ No username found in request - unauthorized');
    return {
      statusCode: 401,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Unauthorized',
        message: 'No username found in Authorization token',
        details: 'Please ensure you are logged in and include a valid Authorization header'
      })
    };
  }

  console.log('✅ Processing request for user:', cognitoUsername || 'anonymous (public endpoint)');

  // Handle OPTIONS preflight
  if (httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({}) };
  }

  try {
    // Wallet endpoints: proxy to Wallet Service
    const walletPath = getWalletPathFromRequestPath(path);
    if (walletPath) {
      return await proxyWalletRequest(event, httpMethod, walletPath, corsHeaders);
    }

    // History belongs to the authenticated driver; never trust a path/body ID.
    if (path.endsWith('/driver/trips') && httpMethod === 'GET') {
      return await getDriverTrips(cognitoUsername, event.queryStringParameters || {}, corsHeaders);
    }

    if (path.endsWith('/driver/vehicles') && ['GET','POST'].includes(httpMethod)) {
      try {
        const result = await require('./driver-vehicles-308').operation({db:dynamodb,GetCommand,TransactWriteCommand,
          driversTable:DRIVERS_TABLE,liveTable:DRIVER_LIVE_STATE_TABLE,bucket:DRIVER_DOCUMENTS_BUCKET},
          {driverId:cognitoUsername,actorId:cognitoUsername,body:httpMethod==='POST'?JSON.parse(event.body||'{}'):null});
        return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
      } catch(error) {
        return {statusCode:error.statusCode||error.status||500,headers:corsHeaders,body:JSON.stringify({error:error.code||'VEHICLE_OPERATION_FAILED'})};
      }
    }

    // Route handling
    if (path.endsWith('/driver/registration-options') && httpMethod === 'GET') {
      return {statusCode:200,headers:corsHeaders,body:JSON.stringify(await loadRegistrationOptions())};
    }
    if (path === '/driver/me' || path.endsWith('/driver/me')) {
      if (httpMethod === 'GET') {
        return await getDriverProfile(cognitoUsername, driverIdFallbacks, bearerToken, corsHeaders);
      } else if (httpMethod === 'PUT') {
        const body = JSON.parse(event.body || '{}');
        return await updateDriverProfile(cognitoUsername, driverIdFallbacks, bearerToken, body, corsHeaders);
      } else if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await createDriverProfile(cognitoUsername, driverIdFallbacks, bearerToken, body, corsHeaders);
      }
    }

    // Profile status check endpoint
    if (path === '/driver/profile-status' || path.endsWith('/driver/profile-status')) {
      if (httpMethod === 'GET') {
        return await getProfileStatus(cognitoUsername, driverIdFallbacks, bearerToken, corsHeaders);
      }
    }

    // Document upload (base64)
    if (path === '/driver/documents/upload' || path.endsWith('/driver/documents/upload')) {
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await uploadDriverDocument(cognitoUsername, driverIdFallbacks, bearerToken, body, corsHeaders);
      }
    }

    // ✨ NEW: Start searching endpoint
    if (path === '/driver/start-searching' || path.endsWith('/driver/start-searching')) {
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await startSearching(cognitoUsername, body, corsHeaders);
      }
    }

    // ✨ NEW: Stop searching endpoint
    if (path === '/driver/stop-searching' || path.endsWith('/driver/stop-searching')) {
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await stopSearching(cognitoUsername, body, corsHeaders);
      }
    }

    if ((path === '/driver/financial-wave-offer' || path.endsWith('/driver/financial-wave-offer')) && httpMethod === 'POST') {
      try {
        const result = await require('./financial-accept-client').invokeFinancialOfferRead(JSON.parse(event.body || '{}'), bearerToken);
        return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      } catch (_) { return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'FINANCIAL_OFFER_NOT_AVAILABLE'})}; }
    }

    // ✨ NEW: Accept Wave Offer endpoint
    if (path === '/driver/accept-wave-offer' || path.endsWith('/driver/accept-wave-offer')) {
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        if (String(body.offerId || '').startsWith('FINO:')) {
          try {
            const {invokeFinancialAcceptance} = require('./financial-accept-client');
            const accepted = await invokeFinancialAcceptance(body, bearerToken);
            return {statusCode:200,headers:corsHeaders,body:JSON.stringify(accepted)};
          } catch (error) {
            const candidate = error.code || error.message;
            const code = ['UNAUTHORIZED','FINANCIAL_DISPATCH_DISABLED','INVALID_FINANCIAL_ACCEPTANCE','FINANCIAL_ACCEPTANCE_CONFLICT','INSUFFICIENT_BALANCE','DRIVER_WALLET_UNAVAILABLE'].includes(candidate) ? candidate : 'FINANCIAL_ACCEPTANCE_UNAVAILABLE';
            return {statusCode:code === 'UNAUTHORIZED' ? 401 : 409,headers:corsHeaders,
              body:JSON.stringify({success:false,code,message:'تعذر تأكيد القبول؛ حدّث الطلب وأعد المحاولة'})};
          }
        }
        return await acceptWaveOffer(cognitoUsername, body, corsHeaders, bearerToken);
      }
    }

    // ✨ NEW: Reject Wave Offer endpoint
    if (path === '/driver/reject-wave-offer' || path.endsWith('/driver/reject-wave-offer')) {
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        if (String(body.offerId || '').startsWith('FINO:')) {
          try {
            const {invokeFinancialAcceptance} = require('./financial-accept-client');
            const declined = await invokeFinancialAcceptance({offerId:body.offerId,orderId:body.orderId,waveNumber:body.waveNumber,driverId:body.driverId},bearerToken,true);
            return {statusCode:200,headers:corsHeaders,body:JSON.stringify(declined)};
          } catch (_) {
            return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'FINANCIAL_DECLINE_UNAVAILABLE'})};
          }
        }
        return await rejectWaveOffer(cognitoUsername, body, corsHeaders, bearerToken);
      }
    }

    // ✨ NEW: Update location endpoint (periodic location updates)
    if (path === '/driver/update-location' || path.endsWith('/driver/update-location')) {
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await updateLocation(cognitoUsername, body, corsHeaders);
      }
    }

    // ✨ NEW: Get map data (stores, regions, hot stores)
    if (path === '/driver/map-data' || path.endsWith('/driver/map-data')) {
      if (httpMethod === 'GET') {
        const queryParams = event.queryStringParameters || {};
        return await getMapData(cognitoUsername, queryParams, corsHeaders);
      }
    }

    if ((path === '/driver/map-activity' || path.endsWith('/driver/map-activity')) && httpMethod === 'POST') {
      try {
        const result=await require('./driver-map-activity').readActivity({db:dynamodb,GetCommand,QueryCommand,driverId:cognitoUsername,input:JSON.parse(event.body||'{}'),tables:{drivers:DRIVERS_TABLE,orders:ORDERS_TABLE,businesses:'WhizzMerchants_Businesses'},regionAccess:require('./driver-work-region-311').create({db:dynamodb,GetCommand})});
        return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
      } catch(e) {return {statusCode:e.code==='MAP_ACTIVITY_INVALID_REQUEST'?400:e.code==='MAP_ACTIVITY_DRIVER_UNAVAILABLE'?403:503,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify({success:false,code:e.code||'MAP_ACTIVITY_UNAVAILABLE'})};}
    }

    if ((path === '/driver/demand-forecast' || path.endsWith('/driver/demand-forecast')) && httpMethod === 'GET') {
      const response = await require('./driver-demand').readDemand({db:dynamodb,GetCommand,driverId:cognitoUsername,
        tables:{drivers:DRIVERS_TABLE,live:DRIVER_LIVE_STATE_TABLE,regions:REGIONS_TABLE,demand:process.env.DEMAND_TABLE,dataset:process.env.DEMAND_DATASET},
        simulationDrivers:process.env.DEMAND_DATASET==='TEST' ? (process.env.DEMAND_SIMULATION_DRIVERS||'').split(',').filter(Boolean) : []});
      return {statusCode:response.statusCode,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(response.result)};
    }

    if ((path === '/driver/offers/displayed' || path.endsWith('/driver/offers/displayed')) && httpMethod === 'POST') {
      try {
        const result=await require('./driver-offer-display-receipt').acknowledgeDisplayedOffer({db:dynamodb,GetCommand,QueryCommand,TransactWriteCommand,driverId:cognitoUsername,value:JSON.parse(event.body||'{}')});
        return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
      } catch(error) {
        const status=error instanceof SyntaxError||error.code==='INVALID_OFFER_RECEIPT'?400:error.code==='OFFER_RECEIPT_FORBIDDEN'?403:error.code==='OFFER_RECEIPT_UNAVAILABLE'?503:null;
        if(!status)throw error;
        return {statusCode:status,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify({success:false,code:error.code||'INVALID_OFFER_RECEIPT'})};
      }
    }

    if ((path === '/driver/cash-payouts' || path.endsWith('/driver/cash-payouts')) && httpMethod === 'POST') {
      try {const result=await require('./financial-accept-client').invokeFinancialOperation(JSON.parse(event.body||'{}'),bearerToken,'driver_cash_payout');
        return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
      } catch(error) {return {statusCode:[400,401,403,409,503].includes(error.statusCode)?error.statusCode:503,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify({success:false,code:error.code||'DRIVER_PAYOUT_UNAVAILABLE'})};}
    }

    if ((path === '/driver/quality-incidents' || path.endsWith('/driver/quality-incidents')) && httpMethod === 'GET') {
      const result=await require('./driver-quality-incidents-290').readIncidents({db:dynamodb,GetCommand,QueryCommand,driverId:cognitoUsername});
      return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
    }
    if ((path === '/driver/quality-incidents/appeal' || path.endsWith('/driver/quality-incidents/appeal')) && httpMethod === 'POST') {
      try {const result=await require('./financial-accept-client').invokeFinancialOperation(JSON.parse(event.body||'{}'),bearerToken,'driver_quality_case');
        return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
      } catch(error) {const codes=['UNAUTHORIZED','INVALID_DRIVER_QUALITY_REVIEW','DRIVER_QUALITY_REVIEW_CONFLICT','DRIVER_QUALITY_CASE_UNAVAILABLE','DRIVER_QUALITY_APPEAL_CONFLICT','DRIVER_QUALITY_REVIEW_LIMIT'];const code=codes.includes(error.code||error.message)?error.code||error.message:'QUALITY_APPEAL_UNAVAILABLE';
        return {statusCode:code==='UNAUTHORIZED'?403:409,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify({success:false,code})};}
    }

    if ((path === '/driver/performance' || path.endsWith('/driver/performance')) && httpMethod === 'GET') {
      if(process.env.DRIVER_PERFORMANCE_SNAPSHOT_READS_ENABLED==='true'){
        const snapshot=await require('./driver-performance-snapshot').readSnapshot({db:dynamodb,GetCommand,driverId:cognitoUsername});
        return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(require('./driver-performance-snapshot').viewForRules(snapshot,event.queryStringParameters?.rules==='4'?4:event.queryStringParameters?.rules==='3'?3:event.queryStringParameters?.rules==='2'?2:1))};
      }
      const result = await require('./driver-performance').readPerformance({db:dynamodb,GetCommand,QueryCommand,driverId:cognitoUsername,
        tables:{offers:'WaveOffers_staging',orders:ORDERS_TABLE,holds:process.env.WALLET_HOLDS_TABLE,drivers:DRIVERS_TABLE,ratings:'whizz-order-ratings-staging',ratingIndex:'DriverRatingChronology281'},rulesVersion:event.queryStringParameters?.rules==='4'?4:event.queryStringParameters?.rules==='3'?3:event.queryStringParameters?.rules==='2'?2:1});
      return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(result)};
    }

    // 📊 NEW: Get driver performance metrics
    if (path === '/driver/metrics' || path.endsWith('/driver/metrics')) {
      if (httpMethod === 'GET') {
        return await getDriverMetrics(cognitoUsername, corsHeaders);
      }
    }

    // 🚗 ACTIVE ORDER APIs
    
    const tripDetailPath=path.match(/\/driver\/trips\/([^/]+)$/);
    if(tripDetailPath&&httpMethod==='GET') {
      const order=(await dynamodb.send(new GetCommand({TableName:ORDERS_TABLE,Key:{PK:'ORDER#'+tripDetailPath[1],SK:'META'},ConsistentRead:true}))).Item;
      if(!order||order.driverId!==cognitoUsername||!require('./driver-trip-history').terminal.includes(order.status))return {statusCode:404,headers:corsHeaders,body:JSON.stringify({success:false,message:'Trip unavailable'})};
      return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify({success:true,trip:await require('./driver-trip-history').tripWithSettlement(order,normalizeOrderPricingToIqd,toNumber,readTripSettlement)})};
    }

    const proofPath=path.match(/\/driver\/orders\/([^/]+)\/delivery-proof(?:\/([^/]+))?$/);
    if(proofPath && (httpMethod==='POST'&&!proofPath[2] || httpMethod==='GET')) {
      let body;
      if(httpMethod==='POST') {
        try {const raw=event.isBase64Encoded?Buffer.from(event.body||'','base64').toString('utf8'):(event.body||'{}');if(raw.length>2100000)throw Error('too large');body=JSON.parse(raw);}
        catch {return {statusCode:400,headers:corsHeaders,body:JSON.stringify({success:false,code:'INVALID_PHOTO_BODY'})};}
      }
      const response=await require('./driver-delivery-proof').deliveryProof({db:dynamodb,s3,GetCommand,UpdateCommand,PutObjectCommand,GetObjectCommand,table:ORDERS_TABLE,bucket:DRIVER_DOCUMENTS_BUCKET,driverId:cognitoUsername,orderId:proofPath[1],body,proofId:httpMethod==='GET'?(proofPath[2]||'list'):undefined,beginUpload:()=>beginDriverUpload(rawDynamodb,cognitoUsername)});
      return {statusCode:response.statusCode,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify(response.result)};
    }

    const tripRoutePath=path.match(/\/driver\/orders\/([^/]+)\/route$/);
    if(tripRoutePath&&httpMethod==='GET') {
      const response=await require('./driver-trip-route').readDriverTripRoute({db:dynamodb,GetCommand,table:ORDERS_TABLE,driverId:cognitoUsername,orderId:tripRoutePath[1]});
      return {statusCode:response.statusCode,headers:corsHeaders,body:JSON.stringify(response.result)};
    }

    // Get specific order by ID
    if (path.match(/^\/driver\/orders\/[^/]+$/) || path.match(/\/driver\/orders\/[^/]+$/)) {
      const orderId = path.split('/').pop();
      if (httpMethod === 'GET') {
        return await getOrderById(cognitoUsername, orderId, corsHeaders);
      }
    }

    // Get current active order
    if (path === '/driver/active-order' || path.endsWith('/driver/active-order')) {
      if (httpMethod === 'GET') {
        return await getActiveOrder(cognitoUsername, corsHeaders);
      }
    }

    // 🆕 Unassign from active order (order stays active, gets reassigned)
    if (path === '/driver/active-order/unassign' || path.endsWith('/driver/active-order/unassign')) {
      console.log(`🔥 UNASSIGN ROUTE HIT! Method: ${httpMethod}, Path: ${path}`);
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        console.log(`📦 Parsed body:`, JSON.stringify(body));
        console.log(`👤 cognitoUsername: ${cognitoUsername}`);
        return await unassignActiveOrder(cognitoUsername, body, corsHeaders);
      }
    }

    // Start heading to store
    if (path.match(/^\/driver\/orders\/[^/]+\/start-heading$/) || path.match(/\/driver\/orders\/[^/]+\/start-heading$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        return await startHeadingToStore(cognitoUsername, orderId, corsHeaders);
      }
    }

    // Arrive at store
    if (path.match(/^\/driver\/orders\/[^/]+\/arrive-store$/) || path.match(/\/driver\/orders\/[^/]+\/arrive-store$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        return await arriveAtStore(cognitoUsername, orderId, corsHeaders);
      }
    }

    // Pickup order
    if (path.match(/^\/driver\/orders\/[^/]+\/pickup$/) || path.match(/\/driver\/orders\/[^/]+\/pickup$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        return await pickupOrder(cognitoUsername, orderId, corsHeaders);
      }
    }

    // Start heading to customer
    if (path.match(/^\/driver\/orders\/[^/]+\/start-heading-to-customer$/) || path.match(/\/driver\/orders\/[^/]+\/start-heading-to-customer$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        return await startHeadingToCustomer(cognitoUsername, orderId, corsHeaders);
      }
    }

    // Arrive at customer
    if (path.match(/^\/driver\/orders\/[^/]+\/arrive-customer$/) || path.match(/\/driver\/orders\/[^/]+\/arrive-customer$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        return await arriveAtCustomer(cognitoUsername, orderId, corsHeaders);
      }
    }

    const financialUnassignPath=path.match(/\/driver\/orders\/([^/]+)\/financial-unassign$/);
    if(financialUnassignPath&&httpMethod==='POST') {
      try {
        const body=JSON.parse(event.body||'{}');
        if(!body||Array.isArray(body)||typeof body!=='object'||Object.keys(body).some(k=>!['offerId','attempt','cashCollected','reason'].includes(k)))throw Error('INVALID_COD_ASSIGNMENT');
        const {invokeFinancialUnassign}=require('./financial-accept-client');
        const result=await invokeFinancialUnassign({...body,orderId:financialUnassignPath[1]},bearerToken);
        return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      } catch {return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'COD_ASSIGNMENT_UNAVAILABLE',message:'تعذر تأكيد فك الإسناد؛ حدّث الطلب قبل إعادة المحاولة'})};}
    }

    const attemptPath=path.match(/\/driver\/orders\/([^/]+)\/delivery-attempt(\/contact)?$/);
    if(attemptPath&&['GET','POST'].includes(httpMethod)) {
      try {
        const contact=!!attemptPath[2];if(contact&&httpMethod!=='POST')throw Error('INVALID_DELIVERY_ATTEMPT');
        const input=httpMethod==='GET'?event.queryStringParameters||{}:JSON.parse(event.body||'{}');
        const fields=httpMethod==='GET'?['offerId','attempt']:contact?['offerId','attempt','eventId','channel']:['offerId','attempt','position'];
        if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!==fields.sort().join(','))throw Error('INVALID_DELIVERY_ATTEMPT');
        const body={...input,attempt:httpMethod==='GET'?Number(input.attempt):input.attempt,orderId:attemptPath[1]};
        const result=await require('./financial-accept-client').invokeFinancialOperation(body,bearerToken,httpMethod==='GET'?'read_delivery_attempt':contact?'record_contact_attempt':'start_delivery_attempt');
        return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      } catch(e) {
        const safe=['INVALID_DELIVERY_ATTEMPT','DELIVERY_ATTEMPT_CONFLICT','ORDER_EXCEPTION_POLICY_REQUIRED','ARRIVAL_LOCATION_REQUIRED','ARRIVAL_LOCATION_STALE','ARRIVAL_OUTSIDE_RADIUS','CONTACT_ATTEMPT_TOO_SOON','NO_RESPONSE_REQUIREMENTS_NOT_MET','EXCEPTION_SETTINGS_UNAVAILABLE','UNAUTHORIZED'];
        return {statusCode:e.code==='UNAUTHORIZED'?401:409,headers:corsHeaders,body:JSON.stringify({success:false,code:safe.includes(e.code||e.message)?e.code||e.message:'DELIVERY_ATTEMPT_UNAVAILABLE'})};
      }
    }

    const cashReviewPath=path.match(/\/driver\/orders\/([^/]+)\/cash-review$/);
    if(cashReviewPath&&httpMethod==='POST'){
      try{const input=JSON.parse(event.body||'{}');if(!input||typeof input!=='object'||Array.isArray(input)||!['READ_CUSTOMER_CASH_CASE','REPORT_CASH_PAYMENT','EXECUTE_CUSTOMER_REFUND'].includes(input.action)||Object.prototype.hasOwnProperty.call(input,'orderId'))throw Error('INVALID_CASH_REVIEW');
       const result=await require('./financial-accept-client').invokeFinancialOperation({...input,orderId:cashReviewPath[1]},bearerToken,'driver_cash_case');return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      }catch(e){const code=e.code||e.message,safe=['UNAUTHORIZED','CASH_REVIEW_FORBIDDEN','CASH_REVIEW_CONFLICT','INVALID_CASH_REVIEW','CASH_REVIEW_UNAVAILABLE','CASH_REVIEW_CLOSED','CASH_REVIEW_PROOF_REQUIRED','REFUND_CUSTODIAN_REQUIRED','REFUND_STATE_CONFLICT','REFUND_SOURCE_PROOF_CHANGED'];return {statusCode:code==='UNAUTHORIZED'?401:409,headers:corsHeaders,body:JSON.stringify({success:false,code:safe.includes(code)?code:'CASH_REVIEW_UNAVAILABLE'})};}
    }

    const continuationPath=path.match(/\/driver\/orders\/([^/]+)\/return-case$/);
    if(continuationPath&&httpMethod==='POST'){
      try{const input=JSON.parse(event.body||'{}');if(!input||typeof input!=='object'||Array.isArray(input)||!['READ_RETURN_CONTINUATION','RECORD_RETURN_HANDOVER','OPEN_CASE_APPEAL'].includes(input.action)||Object.prototype.hasOwnProperty.call(input,'orderId'))throw Error('INVALID_RETURN_CONTINUATION');
       const result=await require('./financial-accept-client').invokeFinancialOperation({...input,orderId:continuationPath[1]},bearerToken,'return_case_driver');return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      }catch(e){const code=e.code||e.message,safe=['UNAUTHORIZED','FORBIDDEN','RETURN_CONTINUATION_CONFLICT','INVALID_RETURN_CONTINUATION','RETURN_RECIPIENT_UNAVAILABLE','CASE_APPEAL_ALREADY_OPEN','CASE_APPEAL_WINDOW_EXPIRED','EXCEPTION_CASE_UNAVAILABLE'];return {statusCode:code==='UNAUTHORIZED'?401:409,headers:corsHeaders,body:JSON.stringify({success:false,code:safe.includes(code)?code:'RETURN_CONTINUATION_UNAVAILABLE'})};}
    }

    // Financial return: original credential is verified again by the sole money writer.
    const returnPath=path.match(/\/driver\/orders\/([^/]+)\/(request-return|arrive-return|report-return-obstacle)$/);
    if(returnPath&&httpMethod==='POST') {
      try {
        const body=JSON.parse(event.body||'{}');
        if(!body||Array.isArray(body)||typeof body!=='object'||Object.keys(body).some(k=>!['offerId','attempt','reason','cashCollected','returnId','position','issueId','note'].includes(k)))throw Error('INVALID_COD_RETURN');
        const {invokeFinancialReturn}=require('./financial-accept-client');
        const result=await invokeFinancialReturn({...body,orderId:returnPath[1]},bearerToken,returnPath[2]==='request-return'?'request_return':returnPath[2]==='report-return-obstacle'?'report_return_obstacle':'arrive_return');
        return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      } catch {return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'COD_RETURN_UNAVAILABLE',message:'تعذر تأكيد حالة العودة؛ حدّث الطلب قبل إعادة المحاولة'})};}
    }

    // Deliver order
    if (path.match(/^\/driver\/orders\/[^/]+\/deliver$/) || path.match(/\/driver\/orders\/[^/]+\/deliver$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await deliverOrder(cognitoUsername, orderId, body, corsHeaders, bearerToken);
      }
    }

    // Report store issue
    if (path.match(/^\/driver\/orders\/[^/]+\/issue$/) || path.match(/\/driver\/orders\/[^/]+\/issue$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await reportStoreIssue(cognitoUsername, orderId, body, corsHeaders);
      }
    }

    // Report customer unreachable
    if (path.match(/^\/driver\/orders\/[^/]+\/customer-unreachable$/) || path.match(/\/driver\/orders\/[^/]+\/customer-unreachable$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        return await reportCustomerUnreachable(cognitoUsername, orderId, corsHeaders);
      }
    }

    // Cancel order by driver
    if (path.match(/^\/driver\/orders\/[^/]+\/cancel-by-driver$/) || path.match(/\/driver\/orders\/[^/]+\/cancel-by-driver$/)) {
      const orderId = path.split('/').slice(-2)[0];
      if (httpMethod === 'POST') {
        const body = JSON.parse(event.body || '{}');
        return await cancelOrderByDriver(cognitoUsername, orderId, body, corsHeaders);
      }
    }

    // 404 for unknown routes
    return {
      statusCode: 404,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Route not found', path, method: httpMethod }),
    };
  } catch (error) {
    console.error('❌ Lambda error:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Internal server error', message: error.message }),
    };
  }
};

/**
 * Get driver profile with fallback + migration to primary id (Cognito sub)
 */
async function getDriverProfile(username, fallbackDriverIds, accessToken, headers) {
  if (!username) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: 'Unauthorized - No username found' }),
    };
  }

  try {
    const { profile } = await ensureProfileUnderPrimaryId(username, fallbackDriverIds, accessToken);

    if (!profile) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: 'Driver profile not found' }),
      };
    }

    const performance=process.env.DRIVER_PERFORMANCE_SNAPSHOT_READS_ENABLED==='true'?await require('./driver-performance-snapshot').readSnapshot({db:dynamodb,GetCommand,driverId:username,includeDetails:false}):null;
    const view=performance?{...profile,customerRating:performance.ratingAllTime?.average??null,customerRatingCount:performance.ratingAllTime?.count??0,performanceProjection:performance.projection}:profile;
    const {pendingProfilePhotoUrl,approvedProfilePhotoUrl,personalDocumentReview,pendingPersonalDocuments,nameChangeRequest,...safeView}=view;
    const review=personalDocumentReview?.profilePhoto;
    const photoReviewStatus=pendingProfilePhotoUrl
      ? review?.documentUrl===pendingProfilePhotoUrl ? review.status : 'PENDING_REVIEW'
      : null;
    const prefix='s3://'+DRIVER_DOCUMENTS_BUCKET+'/drivers/'+username+'/profile_selfie/';
    if(typeof approvedProfilePhotoUrl==='string'&&approvedProfilePhotoUrl.startsWith(prefix)){
      try{
        const object=await s3.send(new GetObjectCommand({Bucket:DRIVER_DOCUMENTS_BUCKET,Key:approvedProfilePhotoUrl.slice(('s3://'+DRIVER_DOCUMENTS_BUCKET+'/').length)}));
        if(['image/jpeg','image/png'].includes(object.ContentType)&&object.ContentLength>0&&object.ContentLength<=2*1024*1024){
          const bytes=await object.Body.transformToByteArray();
          safeView.profilePhoto='data:'+object.ContentType+';base64,'+Buffer.from(bytes).toString('base64');
        }
      }catch{console.warn('Approved driver photo is unavailable');}
    }
    const {profilePhoto:privateReview,...otherReviews}=personalDocumentReview||{};
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ data: { ...safeView,
        ...(personalDocumentReview?{personalDocumentReview:otherReviews}:{}),
        hasApprovedProfilePhoto:!!approvedProfilePhotoUrl,photoReviewStatus,
        canRequestNameChange:process.env.DRIVER_NAME_CHANGE_REQUESTS_ENABLED==='true'&&isDriverApproved(profile),
        ...(nameChangeRequest?{nameChangeRequest:{id:nameChangeRequest.id,status:nameChangeRequest.status,
          proposedName:nameChangeRequest.proposedName,submittedAt:nameChangeRequest.submittedAt}}:{}),
        ...(profile.vehicleRegistry?{
          drivingLicenseStatus:require('./driver-vehicles-308').documentStatus(profile.personalDocumentReview?.drivingLicense,profile.drivingLicenseUrl),
          nationalIdStatus:require('./driver-vehicles-308').documentStatus(profile.personalDocumentReview?.nationalId,profile.nationalIdUrl),
          registrationPaperStatus:profile.vehicleRegistry.items?.[profile.vehicleRegistry.activeId]?require('./driver-vehicles-308').vehicleStatus(profile.vehicleRegistry.items[profile.vehicleRegistry.activeId]):'PENDING_REVIEW',
          vehicleEligibility:require('./driver-vehicles-308').eligibility(profile),
        }:{}), isVerified: isDriverApproved(profile) } }),
    };
  } catch (error) {
    console.error('Error getting profile:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Failed to get profile', message: error.message }),
    };
  }
}

/**
 * Create new driver profile
 */
async function createDriverProfile(username, fallbackDriverIds, accessToken, body, headers) {
  if (!username) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: 'Unauthorized' }),
    };
  }

  try {
    // If there is an existing profile under an old key, migrate it instead of creating a duplicate.
    const existing = await ensureProfileUnderPrimaryId(username, fallbackDriverIds, accessToken);
    if (existing.profile) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          message: 'Profile already exists',
          data: existing.profile,
        }),
      };
    }

    const now = new Date().toISOString();
    
    // Build profile with new schema
    const profile = {
      driverId: username,
      
      // Registration method tracking
      registrationMethod: body.registrationMethod || 'phone', // 'phone' | 'email'
      
      // Contact information (at least one required)
      phoneNumber: body.phoneNumber || null,
      email: body.email || null,
      
      // Profile status
      status: 'PENDING_PROFILE',
      
      // Timestamps
      createdAt: now,
      updatedAt: now,
      verifiedAt: body.verifiedAt || now,
      profileCompletedAt: null, // Set when profile is completed
      
      // Basic info (filled during profile setup)
      name: body.name || null,
      city: body.city || null,
      vehicleType: body.vehicleType || null,
      licenseNumber: body.licenseNumber || null,
      nationalId: body.nationalId || null,
      
      // Document URLs (filled during profile setup)
      drivingLicenseUrl: body.drivingLicenseUrl || null,
      registrationPaperUrl: body.registrationPaperUrl || null,
      
      // Additional fields
      isActive: body.isActive !== undefined ? body.isActive : true,
      isOnline: false,
    };

    await dynamodb.send(new PutCommand({
      TableName: DRIVERS_TABLE,
      Item: profile,
    }));

    console.log('✅ Profile created:', profile);

    return {
      statusCode: 201,
      headers,
      body: JSON.stringify({ 
        message: 'Profile created successfully',
        data: profile 
      }),
    };
  } catch (error) {
    console.error('Error creating profile:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Failed to create profile', message: error.message }),
    };
  }
}

/**
 * Update driver profile
 */
async function updateDriverProfile(username, fallbackDriverIds, accessToken, body, headers) {
  if (!username) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: 'Unauthorized' }),
    };
  }

  try {
    // Ensure profile exists (migrate from old key, or create skeleton) so profile setup can proceed.
    await ensureProfileExists(username, fallbackDriverIds, accessToken);
    const existingProfile = await getDriverProfileItem(username);
    const reviewedIdentityFields = ['name', 'phoneNumber', 'nationalId',
      'nationalIdUrl', 'licenseNumber', 'drivingLicenseUrl'];
    if (isDriverApproved(existingProfile) &&
        reviewedIdentityFields.some(field => body[field] !== undefined &&
          body[field] !== existingProfile[field])) {
      return {statusCode:409, headers, body:JSON.stringify({
        code:'USE_REVIEWED_PROFILE_MANAGEMENT',
        message:'تعديل بيانات الهوية المعتمدة يتطلب مراجعة الإدارة.',
      })};
    }
    let registrationLegal=null;

    console.log('📝 Update profile received body:', JSON.stringify(body, null, 2));
    
    const now = new Date().toISOString();
    
    if (body.profileSchemaVersion === 2) {
      if (process.env.DRIVER_APPROVED_PHOTO_REQUIRED === 'true' &&
          !existingProfile?.pendingProfilePhotoUrl && !existingProfile?.approvedProfilePhotoUrl) {
        return {statusCode:409,headers,body:JSON.stringify({
          code:'DRIVER_PROFILE_PHOTO_REQUIRED',message:'التقط صورة شخصية قبل إرسال التسجيل.'
        })};
      }
      try {
        body = validateRegistration(body, await loadRegistrationOptions());
        const prefix = `s3://${DRIVER_DOCUMENTS_BUCKET}/drivers/${username}/`;
        for (const field of ['drivingLicenseUrl','registrationPaperUrl','nationalIdUrl']) {
          if (typeof body[field] !== 'string' || !body[field].startsWith(prefix)) throw new Error('Invalid document ownership');
        }
      }
      catch (_) { return {statusCode:400,headers,body:JSON.stringify({message:'اختر نوع مركبة ومحافظة ومنطقة عمل مفتوحة مرتبطة بها'})}; }
    }
    if(!existingProfile?.legalAcceptance && (body.profileSchemaVersion===2 || (!isProfileComplete(existingProfile) && isProfileComplete({...existingProfile,...body})))){
      if(body.legalAccepted!==true||!body.legalAcceptance)throw Object.assign(Error('LEGAL_ACCEPTANCE_REQUIRED'),{statusCode:409});
      registrationLegal=await require('./customer-legal-contract-344').consent(dynamodb,GetCommand,process.env.LEGAL_SETTINGS_TABLE,body.legalAcceptance,'DRIVER');
    }
    const vehicleFields=['vehicleType','registrationPaperUrl','vehiclePlate','vehicleInfo','vehicleRegistry','vehicleOperational','personalDocumentReview'];
    if (existingProfile?.vehicleRegistry && vehicleFields.some(k => body[k] !== undefined)) {
      return {statusCode:409,headers,body:JSON.stringify({error:'USE_VEHICLE_MANAGEMENT',message:'استخدم صفحة مركباتي لتعديل المركبة ووثائقها.'})};
    }
    if (isDriverApproved(existingProfile) && ['vehicleType','registrationPaperUrl','home_region_id','work_region_id','governorate_id'].some(k=>body[k]!==undefined&&body[k]!==existingProfile[k])) {
      return {statusCode:409,headers,body:JSON.stringify({error:'USE_VEHICLE_MANAGEMENT',message:'تغيير المركبة أو منطقة العمل يتطلب مراجعة الإدارة.'})};
    }
    for (const k of ['drivingLicenseUrl','registrationPaperUrl','nationalIdUrl']) {
      if (body[k] !== undefined && !require('./driver-vehicles-308').owns(body[k],username,DRIVER_DOCUMENTS_BUCKET)) {
        return {statusCode:400,headers,body:JSON.stringify({error:'DOCUMENT_OWNERSHIP_INVALID'})};
      }
    }
    if (body.vehiclePlate !== undefined && (typeof body.vehiclePlate !== 'string' || !body.vehiclePlate.trim() || body.vehiclePlate.length > 40)) {
      return {statusCode:400,headers,body:JSON.stringify({error:'INVALID_VEHICLE_PLATE'})};
    }
    // Build update expression dynamically
    const updates = [];
    const expressionAttributeNames = {};
    const expressionAttributeValues = {};
    
    // Fields that can be updated
    const updatableFields = [
      'name', 'city', 'vehicleType', 'vehiclePlate', 'licenseNumber', 'nationalId',
      'phoneNumber', 'email', 'registrationMethod',
      'drivingLicenseUrl', 'registrationPaperUrl', 'nationalIdUrl',
      'profileSchemaVersion', 'country_id', 'country_code', 'country_name', 'work_region_id', 'work_region_name',
      // Administrative status/verification and availability are server-controlled.
      // ✨ New region and address fields
      'home_region_id', 'home_region_name', 'home_address_text',
      'governorate_id', 'governorate_name',
      'parent_district_id', 'parent_district_name'
    ];

    let fieldCount = 0;
    for (const field of updatableFields) {
      console.log(`🔍 Checking field '${field}': value=${body[field]}, type=${typeof body[field]}, included=${body[field] !== undefined && body[field] !== null}`);
      if (body[field] !== undefined && body[field] !== null) {
        const placeholder = `:val${fieldCount}`;
        updates.push(`#${field} = ${placeholder}`);
        expressionAttributeNames[`#${field}`] = field;
        expressionAttributeValues[placeholder] = body[field];
        fieldCount++;
      }
    }

    if(registrationLegal){updates.push('#legalAcceptance = :legalAcceptance');expressionAttributeNames['#legalAcceptance']='legalAcceptance';expressionAttributeValues[':legalAcceptance']={schemaVersion:1,subjectId:username,acceptedAt:now,...require('./customer-legal-contract-344').pin(registrationLegal.bundle),documentSnapshot:registrationLegal.bundle};}

    // Always update updatedAt
    updates.push('#updatedAt = :updatedAt');
    expressionAttributeNames['#updatedAt'] = 'updatedAt';
    expressionAttributeValues[':updatedAt'] = now;

    if (isProfileComplete({ ...existingProfile, ...body })) {
      updates.push('#profileCompletedAt = :profileCompletedAt');
      expressionAttributeNames['#profileCompletedAt'] = 'profileCompletedAt';
      expressionAttributeValues[':profileCompletedAt'] = now;
      if (!isDriverApproved(existingProfile) &&
          !['BANNED', 'SUSPENDED', 'REJECTED'].includes(existingProfile?.status)) {
        updates.push('#status = :pendingReview');
        expressionAttributeNames['#status'] = 'status';
        expressionAttributeValues[':pendingReview'] = 'PENDING_REVIEW';
      }
    }

    if (updates.length === 0) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    const updateExpression = 'SET ' + updates.join(', ');

    console.log('🔄 Update expression:', updateExpression);
    console.log('🔄 Attribute names:', expressionAttributeNames);
    console.log('🔄 Attribute values:', expressionAttributeValues);

    const updateInput = {
      TableName: DRIVERS_TABLE,
      Key: { driverId: username },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
    };
    let result;
    if(registrationLegal){
      await dynamodb.send(new TransactWriteCommand({TransactItems:[registrationLegal.condition,{Update:updateInput}]}));
      result={Attributes:(await dynamodb.send(new GetCommand({TableName:DRIVERS_TABLE,Key:{driverId:username},ConsistentRead:true}))).Item};
    }else result=await dynamodb.send(new UpdateCommand({...updateInput,ReturnValues:'ALL_NEW'}));

    console.log('✅ Profile updated:', result.Attributes);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ 
        message: 'Profile updated successfully',
        data: result.Attributes 
      }),
    };
  } catch (error) {
    console.error('Error updating profile:', error);
    if(['LEGAL_ACCEPTANCE_REQUIRED','LEGAL_VERSION_CHANGED','LEGAL_DOCUMENTS_UNAVAILABLE'].includes(error.code||error.message))return {statusCode:error.statusCode||409,headers,body:JSON.stringify({code:error.code||error.message,message:'راجع السياسات المنشورة ووافق عليها قبل إرسال بياناتك'})};
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Failed to update profile', message: error.message }),
    };
  }
}

/**
 * Get profile completion status
 */
async function getProfileStatus(username, fallbackDriverIds, accessToken, headers) {
  if (!username) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: 'Unauthorized' }),
    };
  }

  try {
    const { profile } = await ensureProfileUnderPrimaryId(username, fallbackDriverIds, accessToken);

    if (!profile) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ 
          profileExists: false,
          status: 'PENDING_PROFILE',
          isComplete: false,
          missingFields: ['all']
        }),
      };
    }

    const missingFields = [];
    
    if (profile.profileSchemaVersion === 2 || profile.vehicleRegistry?.schemaVersion === 1) {
      for (const field of (profile.vehicleRegistry?.schemaVersion===1?['name','work_region_id','drivingLicenseUrl','nationalIdUrl']:['name','country_id','governorate_id','work_region_id','home_address_text','drivingLicenseUrl','registrationPaperUrl','nationalIdUrl'])) {
        if (!profile[field]) missingFields.push(field);
      }
    } else {
    // Check required fields
    if (!profile.name) missingFields.push('name');
    if (!profile.city) missingFields.push('city');
    if (!profile.vehicleType) missingFields.push('vehicleType');
    if (!profile.licenseNumber) missingFields.push('licenseNumber');
    if (!profile.nationalId) missingFields.push('nationalId');
    if (!profile.drivingLicenseUrl) missingFields.push('drivingLicenseUrl');
    
    // Registration paper required for car/motorcycle
    if ((profile.vehicleType === 'car' || profile.vehicleType === 'motorcycle') 
        && !profile.registrationPaperUrl) {
      missingFields.push('registrationPaperUrl');
    }

    }
    const isComplete = missingFields.length === 0;

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        profileExists: true,
        status: profile.status || 'PENDING_PROFILE',
        isComplete,
        missingFields,
        profileCompletedAt: profile.profileCompletedAt || null,
      }),
    };
  } catch (error) {
    console.error('Error getting profile status:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Failed to get profile status', message: error.message }),
    };
  }
}

/**
 * Check if profile has all required fields
 */
function isProfileComplete(profile) {
  if (profile.profileSchemaVersion === 2 || profile.vehicleRegistry?.schemaVersion === 1) {
    return (profile.vehicleRegistry?.schemaVersion===1?['name','work_region_id','drivingLicenseUrl','nationalIdUrl']:['name','country_id','governorate_id','work_region_id','home_address_text','drivingLicenseUrl','registrationPaperUrl','nationalIdUrl']).every(field=>typeof profile[field]==='string'&&profile[field].trim().length>0);
  }
  const requiredFields = ['name', 'city', 'vehicleType', 'licenseNumber', 'nationalId', 'drivingLicenseUrl'];
  
  for (const field of requiredFields) {
    if (!profile[field]) return false;
  }
  
  // Check registration paper for car/motorcycle
  if ((profile.vehicleType === 'car' || profile.vehicleType === 'motorcycle') 
      && !profile.registrationPaperUrl) {
    return false;
  }
  
  return true;
}

/**
 * Upload driver document (base64) and store in S3
 * POST /driver/documents/upload
 * Body: { documentType, fileName, contentType, fileData, phoneNumber? }
 */
async function uploadDriverDocument(username, fallbackDriverIds, accessToken, body, headers) {
  let finishUpload;
  if (!username) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ success: false, message: 'Unauthorized' }),
    };
  }

  if (!DRIVER_DOCUMENTS_BUCKET) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, message: 'Document storage not configured' }),
    };
  }

  try {
    const documentType = body.documentType;
    const fileName = body.fileName;
    const contentType = body.contentType;
    const fileData = body.fileData;

    if (!documentType || !fileName || !contentType || !fileData) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, message: 'Missing required fields' }),
      };
    }

    // Ensure profile exists so subsequent PUT /driver/me doesn't 404.
    await ensureProfileExists(username, fallbackDriverIds, accessToken);

    finishUpload = await beginDriverUpload(rawDynamodb, username);

    const now = new Date().toISOString();
    const safeFileName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!['driving_license','registration_paper','national_id','profile_selfie','name_change_evidence'].includes(documentType)) throw new Error('Invalid document type');
    if (body.vehicleId !== undefined && (documentType !== 'registration_paper' || typeof body.vehicleId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(body.vehicleId))) {
      return {statusCode:400,headers,body:JSON.stringify({error:'VEHICLE_DATA_INVALID'})};
    }
    const ownerProfile = await getDriverProfileItem(username);
    if (documentType === 'name_change_evidence') {
      const error = (statusCode, code) => ({statusCode, headers, body:JSON.stringify({code})});
      if (process.env.DRIVER_NAME_CHANGE_REQUESTS_ENABLED !== 'true') return error(409,'NAME_CHANGE_UNAVAILABLE');
      if (!isDriverApproved(ownerProfile)) return error(409,'DRIVER_ACCOUNT_NOT_APPROVED');
      if (ownerProfile.nameChangeRequest?.status === 'PENDING_REVIEW') return error(409,'NAME_CHANGE_ALREADY_PENDING');
      const proposedName = typeof body.proposedName === 'string' ? body.proposedName.trim().normalize('NFC') : '';
      if (!proposedName || proposedName.length > 100 || /[\p{Cc}\p{Cf}]/u.test(proposedName) ||
          proposedName === String(ownerProfile.name || ownerProfile.fullName || '').trim().normalize('NFC')) {
        return error(400,'INVALID_PROPOSED_NAME');
      }
      if (typeof fileData !== 'string' || fileData.length > 5600000 ||
          fileData.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(fileData)) return error(400,'INVALID_DOCUMENT');
      const bytes = Buffer.from(fileData,'base64');
      const extension = contentType === 'image/png' && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'png'
        : contentType === 'image/jpeg' && bytes[0]===255 && bytes[1]===216 && bytes[2]===255 ? 'jpg'
        : contentType === 'application/pdf' && bytes.subarray(0,5).toString()==='%PDF-' ? 'pdf' : null;
      if (!extension || bytes.length < 8 || bytes.length > 4*1024*1024) return error(400,'INVALID_DOCUMENT');
      const id=crypto.randomUUID();
      const key='drivers/'+username+'/name_change_evidence/'+id+'.'+extension;
      await s3.send(new PutObjectCommand({Bucket:DRIVER_DOCUMENTS_BUCKET,Key:key,Body:bytes,ContentType:contentType}));
      const request={id,status:'PENDING_REVIEW',proposedName,evidenceUrl:'s3://'+DRIVER_DOCUMENTS_BUCKET+'/'+key,submittedAt:now};
      const vehicleReview=require('./driver-vehicles-308');
      const guard=vehicleReview.fence(DRIVERS_TABLE,{driverId:username},ownerProfile,
        [...vehicleReview.criticalFields,'name','fullName','nameChangeRequest']).ConditionCheck;
      await dynamodb.send(new TransactWriteCommand({TransactItems:[{Update:{
        ...guard,UpdateExpression:'SET #request=:request,#time=:time',
        ExpressionAttributeNames:{...guard.ExpressionAttributeNames,'#request':'nameChangeRequest','#time':'updatedAt'},
        ExpressionAttributeValues:{...guard.ExpressionAttributeValues,':request':request,':time':now},
      }}]}));
      return {statusCode:200,headers,body:JSON.stringify({success:true,requestId:id,status:request.status})};
    }
    if (documentType === 'registration_paper' && ownerProfile?.vehicleRegistry && !body.vehicleId) {
      return {statusCode:409,headers,body:JSON.stringify({error:'USE_VEHICLE_MANAGEMENT'})};
    }
    const key = body.vehicleId
      ? `drivers/${username}/vehicles/${body.vehicleId}/${now}_${safeFileName}`
      : `drivers/${username}/${documentType}/${now}_${safeFileName}`;
    if (documentType === 'profile_selfie' && (
      typeof fileData !== 'string' || fileData.length > 5600000 ||
      fileData.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(fileData)
    )) return {statusCode:400,headers,body:JSON.stringify({code:'INVALID_DOCUMENT'})};
    const buffer = Buffer.from(String(fileData), 'base64');
    if (documentType === 'profile_selfie' && (
      buffer.length < 8 || buffer.length > 2 * 1024 * 1024 ||
      !(contentType === 'image/jpeg' && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 ||
        contentType === 'image/png' && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
    )) return {statusCode:400,headers,body:JSON.stringify({code:'INVALID_DOCUMENT'})};

    await s3.send(new PutObjectCommand({
      Bucket: DRIVER_DOCUMENTS_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: contentType,
    }));

    const documentUrl = `s3://${DRIVER_DOCUMENTS_BUCKET}/${key}`;

    // Persist onto profile for completeness checks.
    const urlField = documentType === 'driving_license'
      ? 'drivingLicenseUrl'
      : documentType === 'registration_paper'
        ? 'registrationPaperUrl'
        : documentType === 'national_id' ? 'nationalIdUrl'
          : documentType === 'profile_selfie' ? 'pendingProfilePhotoUrl' : null;

    if (documentType === 'profile_selfie') {
      const guard = require('./driver-vehicles-308').fence(DRIVERS_TABLE, {driverId: username}, ownerProfile).ConditionCheck;
      await dynamodb.send(new TransactWriteCommand({TransactItems: [
        {Update:{...guard,UpdateExpression:'SET #photo=:photo,#time=:time',
          ExpressionAttributeNames:{...guard.ExpressionAttributeNames,'#photo':'pendingProfilePhotoUrl','#time':'updatedAt'},
          ExpressionAttributeValues:{...guard.ExpressionAttributeValues,':photo':documentUrl,':time':now}}}
      ]}));
    } else if ((documentType === 'driving_license' || documentType === 'national_id') &&
        (isDriverApproved(ownerProfile) || ownerProfile?.personalDocumentReview?.[urlField.slice(0, -3)])) {
      const kind = urlField.slice(0, -3);
      const guard = require('./driver-vehicles-308').fence(DRIVERS_TABLE, {driverId: username}, ownerProfile).ConditionCheck;
      await dynamodb.send(new TransactWriteCommand({TransactItems: [
        {Update:{...guard,UpdateExpression:'SET #pending=:pending,#time=:time',
          ExpressionAttributeNames:{...guard.ExpressionAttributeNames,'#pending':'pendingPersonalDocuments','#time':'updatedAt'},
          ExpressionAttributeValues:{...guard.ExpressionAttributeValues,
            ':pending':{...ownerProfile.pendingPersonalDocuments,[kind]:{url:documentUrl,submittedAt:now}},':time':now}}}
      ]}));
    } else if (urlField && !body.vehicleId) {
      await dynamodb.send(new UpdateCommand({
        TableName: DRIVERS_TABLE,
        Key: { driverId: username },
        UpdateExpression: 'SET #urlField = :url, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#urlField': urlField,
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':url': documentUrl,
          ':updatedAt': now,
        },
      }));
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        documentUrl,
        message: 'تم رفع المستند بنجاح',
      }),
    };
  } catch (error) {
    console.error('❌ Document upload failed:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, message: 'فشل رفع المستند', error: error.message }),
    };
  } finally {
    if (finishUpload) {
      try { await finishUpload(); }
      catch (_) { console.error('Document upload operation requires reconciliation'); }
    }
  }
}

/**
 * ✨ Start searching for orders
 * POST /driver/start-searching
 * Body: { lat: number, lng: number, deviceInfo?: object }
 */
async function startSearching(driverId, body, headers) {
  try {
    const { lat, lng, deviceInfo, offerDeviceId = null } = body;
    if (offerDeviceId !== null && (typeof offerDeviceId !== 'string' || !/^offer-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(offerDeviceId))) {
      return {statusCode:400,headers,body:JSON.stringify({success:false,code:'INVALID_REQUEST'})};
    }

    if (!lat || !lng) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ 
          success: false, 
          message: 'الإحداثيات مطلوبة (lat, lng)' 
        })
      };
    }

    console.log(`📍 Driver ${driverId} requesting to start searching at (${lat}, ${lng})`);

    // ============================================
    // الخطوة 1: التحقق من حالة السائق
    // ============================================
    const driverResult = await dynamodb.send(new GetCommand({
      TableName: DRIVERS_TABLE,
      Key: { driverId }
    }));

    if (!driverResult.Item) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ 
          success: false, 
          message: 'السائق غير موجود' 
        })
      };
    }

    const driver = driverResult.Item;
    if(process.env.DRIVER_APPROVED_PHOTO_REQUIRED==='true'&&!driver.approvedProfilePhotoUrl){
      return {statusCode:403,headers,body:JSON.stringify({
        success:false,code:'DRIVER_APPROVED_PHOTO_REQUIRED',
        message:'ارفع صورة شخصية من شاشة المزيد وانتظر اعتمادها قبل بدء البحث.'
      })};
    }


    const vehiclesModule=require('./driver-vehicles-308');
    if(vehiclesModule.enforce(driver)){
      const eligibility=vehiclesModule.eligibility(driver);
      if(!eligibility.eligible)return {statusCode:403,headers,body:JSON.stringify({success:false,code:eligibility.code,
        message:'تحتاج المركبة أو وثائقك إلى مراجعة. افتح المزيد ← مركباتي للاطلاع على الحالة.'})};
    }
    // فحص الحالة
    if (!isDriverApproved(driver)) {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ 
          success: false, 
          code: 'DRIVER_NOT_VERIFIED',
          message: 'حسابك بانتظار تحقق الإدارة. لا يمكنك استقبال الطلبات قبل الموافقة.'
        })
      };
    }

    if (driver.status === 'BANNED' || driver.status === 'SUSPENDED') {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ 
          success: false, 
          message: 'تم إيقاف حسابك. تواصل مع الدعم' 
        })
      };
    }

    const guardedSearchWrite = async command => {
      const name=command.constructor.name;
      if(!['PutCommand','UpdateCommand'].includes(name)||command.input.TableName!==DRIVER_LIVE_STATE_TABLE)return dynamodb.send(command);
      const operation={...command.input};delete operation.ReturnValues;
      return dynamodb.send(new TransactWriteCommand({TransactItems:[
        require('./driver-vehicles-308').fence(DRIVERS_TABLE,{driverId},driver),
        ...permission.guards,
        {[name==='PutCommand'?'Put':'Update']:operation},
      ]}));
    };

    // ============================================
    // الخطوة 2: تحديد المنطقة الحالية
    // ============================================
    const regionInfo = await determineRegionFromCoordinates(lat, lng, driver);

    if (!regionInfo) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ 
          success: false, 
          message: 'لا يمكن تحديد المنطقة من موقعك الحالي' 
        })
      };
    }

    const { 
      region_id, 
      region_name, 
      district_id, 
      district_name, 
      governorate_id, 
      governorate_name,
      is_active 
    } = regionInfo;

    // فحص: هل المنطقة نشطة؟
    if (!is_active) {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ 
          success: false, 
          message: `خدمة التوصيل غير متوفرة في منطقة ${region_name}` 
        })
      };
    }

    // فحص: هل السائق مسموح له بالعمل في هذه المنطقة؟
    console.log(`🔍 فحص صلاحيات السائق:`);
    console.log(`   - home_region_id: ${driver.home_region_id}`);
    console.log(`   - home_region_level: ${driver.home_region_level || 3}`);
    console.log(`   - target region_id: ${region_id}`);
    console.log(`   - target region_name: ${region_name}`);
    console.log(`   - target region_level: ${regionInfo.region_level || 3}`);
    console.log(`   - home_governorate_id: ${driver.governorate_id}`);
    console.log(`   - target governorate_id: ${governorate_id}`);
    console.log(`   - driver level: ${driver.level || 'Bronze (default)'}`);
    
    const permission = await checkDriverRegionPermission(driver, region_id, {lat,lng});
    console.log(`✅ نتيجة فحص الصلاحيات: allowed=${permission.allowed}`);

    if (!permission.allowed) {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ 
          success: false, 
          message: `لا يمكنك العمل في ${region_name}. ${permission.suggestion}` 
        })
      };
    }

    // ============================================
    // الخطوة 3: البحث عن WebSocket Connection (اختياري)
    // ============================================
    console.log(`🔍 Searching for WebSocket connection for driver: ${driverId}`);
    
    let connectionId = null;
    
    try {
      // ✅ Support both connection table schemas:
      // - staging: connectionId hash key + GSI (userId-connectedAt-index)
      // - dev/legacy: PK/SK + GSI1 (GSI1PK = DRIVER#<id>)
      let connectionResult = null;

      // 1) Try staging index first (fast + ordered by connectedAt)
      try {
        connectionResult = await dynamodb.send(new QueryCommand({
          TableName: WEBSOCKET_CONNECTIONS_TABLE,
          IndexName: 'userId-connectedAt-index',
          KeyConditionExpression: 'userId = :userId',
          ScanIndexForward: false,
          Limit: 10,
          FilterExpression: 'isActive = :active AND (#status = :activeStatus OR #status = :connectedStatus) AND entityType = :driver',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':userId': driverId,
            ':active': true,
            ':activeStatus': 'active',
            ':connectedStatus': 'connected',
            ':driver': 'driver'
          }
        }));
      } catch (stagingIndexError) {
        // Index may not exist in dev/legacy
        console.log(`ℹ️ userId-connectedAt-index not available; trying GSI1...`);
      }

      // 2) Fallback to legacy GSI1 (dev)
      if (!connectionResult) {
        connectionResult = await dynamodb.send(new QueryCommand({
          TableName: WEBSOCKET_CONNECTIONS_TABLE,
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :gsi1pk',
          FilterExpression: 'isActive = :active AND (#status = :activeStatus OR #status = :connectedStatus)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':gsi1pk': `DRIVER#${driverId}`,
            ':active': true,
            ':activeStatus': 'active',
            ':connectedStatus': 'connected'
          }
        }));
      }
      
      if (connectionResult.Items && connectionResult.Items.length > 0) {
        // ✅ FIX: إذا كان هناك عدة اتصالات، أخذ الأحدث حسب lastHeartbeat
        const sortedConnections = connectionResult.Items.sort((a, b) => {
          const aTime = new Date(a.lastHeartbeat || a.connectedAt || 0).getTime();
          const bTime = new Date(b.lastHeartbeat || b.connectedAt || 0).getTime();
          return bTime - aTime; // الأحدث أولاً
        });
        
        connectionId = sortedConnections[0].connectionId;
        console.log(`✅ Found ${connectionResult.Items.length} WebSocket connection(s), using latest: ${connectionId}`);
        if (connectionResult.Items.length > 1) {
          console.log(`⚠️ Driver has ${connectionResult.Items.length} active connections - using most recent`);
        }
      } else {
        console.log(`ℹ️ No WebSocket connection yet - will be updated when driver connects`);
      }
    } catch (queryError) {
      console.warn(`⚠️ Error querying connection (non-critical):`, queryError);
      console.log(`ℹ️ Continuing without connectionId - will be synced on WebSocket connect`);
    }

    // ============================================
    // الخطوة 4: حساب المناطق المسموحة والمقاييس (Wave System)
    // ============================================
    console.log('🌊 Wave System: Calculating allowed regions and metrics snapshot...');
    
    // 4.1: حساب المناطق المسموحة من RegionNeighbors
    const allowedRegions = await calculateAllowedRegions(region_id);
    
    // 4.2: جلب snapshot للمقاييس من WizzDriverPerformanceMetrics
    const metricsSnapshot = await getDriverMetricsSnapshot(driverId);

    // ============================================
    // الخطوة 5: تحديث WizzDriverLiveState
    // ============================================
    const now = new Date().toISOString();
    
    // 🔄 الحصول على الحالة الحالية للسائق (للحفاظ على currentOrderId إذا كان موجوداً)
    let finalConnectionId = connectionId;
    let existingCurrentOrderId = null;
    let existingActiveOrdersCount = 0;
    
    const existingState = await dynamodb.send(new GetCommand({
      TableName: DRIVER_LIVE_STATE_TABLE,
      Key: { driverId }
    }));
    
    if (existingState.Item) {
      if (!finalConnectionId && existingState.Item.connectionId) {
        finalConnectionId = existingState.Item.connectionId;
        console.log(`ℹ️ Using existing connectionId from LiveState: ${finalConnectionId}`);
      }
      
      // 🚨 الحفاظ على currentOrderId و activeOrdersCount إذا كان السائق لديه طلب نشط
      if (existingState.Item.currentOrderId) {
        existingCurrentOrderId = existingState.Item.currentOrderId;
        existingActiveOrdersCount = existingState.Item.activeOrdersCount || 1;
        console.log(`🚨 CRITICAL: Driver has active order ${existingCurrentOrderId} - preserving it!`);
      }
    }

    // ⚠️ إذا كان لدى السائق طلب نشط، نستخدم UpdateCommand بدلاً من PutCommand
    // لتجنب حذف currentOrderId
    if (existingCurrentOrderId) {
      console.log(`🔄 Using UpdateCommand to preserve active order ${existingCurrentOrderId}`);
      
      await guardedSearchWrite(new UpdateCommand({
        TableName: DRIVER_LIVE_STATE_TABLE,
        Key: { driverId },
        UpdateExpression: `
          SET #status = :status,
              isActive = :isActive,
              isSearching = :isSearching,
              connectionStatus = :connectionStatus,
              connectionId = :connectionId,
              lat = :lat,
              lng = :lng,
              locationUpdatedAt = :now,
              current_work_region_id = :region_id,
              parent_district_id = :district_id,
              governorate_id = :governorate_id,
              region_mode = :region_mode,
              home_region_id = :home_region_id,
              allowed_region_ids = :allowed_region_ids,
              allowed_region_ids_priority0 = :allowed_region_ids_priority0,
              allowed_region_ids_priority1 = :allowed_region_ids_priority1,
              metricsSnapshot_acceptanceRate = :metricsSnapshot_acceptanceRate,
              metricsSnapshot_completionRate = :metricsSnapshot_completionRate,
              metricsSnapshot_responseRate = :metricsSnapshot_responseRate,
              metricsSnapshot_consecutiveRejections = :metricsSnapshot_consecutiveRejections,
              metricsSnapshot_totalOffersWindow = :metricsSnapshot_totalOffersWindow,
              metricsSnapshot_totalTrips = :metricsSnapshot_totalTrips,
              currentWaveOfferId = :null,
              searchPushDeviceId = :searchPushDeviceId,
              searchStartedAt = :now,
              lastOnlineAt = :now,
              lastUpdated = :now
        `,
        ExpressionAttributeNames: {
          '#status': 'status'
        },
        ExpressionAttributeValues: {
          ':status': 'busy', // السائق مشغول بطلب نشط
          ':isActive': true,
          ':searchPushDeviceId': offerDeviceId,
          ':isSearching': true, // يمكن للسائق البحث عن طلبات جديدة أثناء تنفيذ طلب
          ':connectionStatus': 'connected',
          ':connectionId': finalConnectionId,
          ':lat': lat,
          ':lng': lng,
          ':region_id': region_id,
          ':district_id': district_id,
          ':governorate_id': governorate_id,
          ':region_mode': region_id === driver.home_region_id ? 'home' : 'custom',
          ':home_region_id': driver.home_region_id || region_id,
          ':allowed_region_ids': allowedRegions.all,
          ':allowed_region_ids_priority0': allowedRegions.priority0,
          ':allowed_region_ids_priority1': allowedRegions.priority1,
          ':metricsSnapshot_acceptanceRate': metricsSnapshot.acceptanceRate,
          ':metricsSnapshot_completionRate': metricsSnapshot.completionRate,
          ':metricsSnapshot_responseRate': metricsSnapshot.responseRate,
          ':metricsSnapshot_consecutiveRejections': metricsSnapshot.consecutiveRejections,
          ':metricsSnapshot_totalOffersWindow': metricsSnapshot.totalOffersWindow,
          ':metricsSnapshot_totalTrips': metricsSnapshot.totalTrips || 0,
          ':null': null,
          ':now': now
        }
      }));
      
      console.log(`✅ Driver ${driverId} state updated while preserving active order ${existingCurrentOrderId}`);
      
    } else {
      // السائق ليس لديه طلب نشط - يمكن استخدام PutCommand بأمان
      console.log(`✅ No active order - using PutCommand for fresh state`);
      
      await guardedSearchWrite(new PutCommand({
        TableName: DRIVER_LIVE_STATE_TABLE,
        Item: {
          driverId: driverId,

          // حالة السائق
          status: 'available',
          isActive: true,
          searchPushDeviceId: offerDeviceId,
          isSearching: true,              // ⭐ المفتاح!

          // الاتصال
          connectionStatus: 'connected',
          connectionId: finalConnectionId,

          // الموقع الحالي
          lat: lat,
          lng: lng,
          locationUpdatedAt: now,

          // المنطقة الحالية
          current_work_region_id: region_id,
          parent_district_id: district_id,
          governorate_id: governorate_id,
          region_mode: region_id === driver.home_region_id ? 'home' : 'custom',

          // ✨ Wave System: المنطقة المنزلية والمناطق المسموحة
          home_region_id: driver.home_region_id || region_id,
          allowed_region_ids: allowedRegions.all,
          allowed_region_ids_priority0: allowedRegions.priority0,
          allowed_region_ids_priority1: allowedRegions.priority1,

          // ✨ Wave System: Snapshot للمقاييس
          metricsSnapshot_acceptanceRate: metricsSnapshot.acceptanceRate,
          metricsSnapshot_completionRate: metricsSnapshot.completionRate,
          metricsSnapshot_responseRate: metricsSnapshot.responseRate, // ✨ NEW
          metricsSnapshot_consecutiveRejections: metricsSnapshot.consecutiveRejections,
          metricsSnapshot_totalOffersWindow: metricsSnapshot.totalOffersWindow,
          metricsSnapshot_totalTrips: metricsSnapshot.totalTrips || 0,

          // ✨ Wave System: معلومات الطلب/العرض الحالي
          currentOrderId: null,
          currentWaveOfferId: null,

          // معلومات الوردية
          searchStartedAt: now,
          shiftStartTime: now,
          lastOnlineAt: now,
          lastUpdated: now,

          // الأداء
          activeOrdersCount: 0
        }
      }));
    }

    console.log(`✅ Driver ${driverId} is now searching in ${region_name}`);
    console.log(`🌊 Wave System fields added: allowed_region_ids=${allowedRegions.all.length}, metrics snapshot ready`);

    // ============================================
    // الخطوة 6: الرد للتطبيق
    // ============================================
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        status: 'searching',
        message: `تم تفعيل البحث عن الطلبات في منطقة: ${region_name}`,
        data: {
          current_work_region: {
            id: region_id,
            name: region_name,
            district_name: district_name,
            governorate_name: governorate_name
          },
          driver_level: driver.level || 'Bronze',
          started_at: now
        }
      })
    };

  } catch (error) {
    console.error('❌ Error in start-searching:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ 
        success: false, 
        message: 'حدث خطأ غير متوقع',
        error: error.message 
      })
    };
  }
}

/**
 * ✨ Stop searching for orders
 * POST /driver/stop-searching
 * 
 * Enhanced for Wave System:
 * - Checks for pending wave offers
 * - Checks for active orders
 * - Cleans up currentWaveOfferId and currentOrderId
 */
async function stopSearching(driverId, body, headers) {
  try {
    console.log(`🛑 Driver ${driverId} stopping search`);

    // ============================================
    // الخطوة 1: جلب الحالة الحالية
    // ============================================
    const liveStateResult = await dynamodb.send(new GetCommand({
      TableName: DRIVER_LIVE_STATE_TABLE,
      Key: { driverId }, ConsistentRead: true
    }));

    if (!liveStateResult.Item) {
      console.warn(`⚠️ Driver ${driverId} has no live state`);
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({
          success: false,
          message: 'حالة السائق غير موجودة'
        })
      };
    }

    const currentState = liveStateResult.Item;
    if(currentState.isSearching===true&&currentState.searchPushDeviceId&&currentState.searchPushDeviceId!==body.offerDeviceId)
      return {statusCode:409,headers,body:JSON.stringify({success:false,code:'SEARCH_DEVICE_CHANGED',message:'البحث نشط على جهاز آخر.'})};

    // ============================================
    // الخطوة 2: التحقق من وجود طلب نشط
    // ============================================
    if (currentState.currentOrderId || (currentState.activeOrdersCount ?? 0) !== 0) {
      console.warn(`⚠️ Driver ${driverId} has active order ${currentState.currentOrderId}`);
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          success: false,
          message: 'لا يمكن إيقاف البحث أثناء وجود طلب نشط',
          activeOrderId: currentState.currentOrderId
        })
      };
    }

    const guardedStopWrite = command => {
      const guard=require('./driver-vehicles-308').fence(DRIVER_LIVE_STATE_TABLE,{driverId},currentState,
        ['driverId','status','isActive','isSearching','currentOrderId','activeOrdersCount','currentWaveOfferId','searchPushDeviceId']).ConditionCheck;
      return dynamodb.send(new UpdateCommand({...command.input,ConditionExpression:guard.ConditionExpression,
        ExpressionAttributeNames:{...command.input.ExpressionAttributeNames,...guard.ExpressionAttributeNames},
        ExpressionAttributeValues:{...command.input.ExpressionAttributeValues,...guard.ExpressionAttributeValues}}));
    };

    // ============================================
    // الخطوة 3: معالجة العرض المعلق (إن وجد)
    // ============================================
    let pendingOfferInfo = null;
    if (currentState.currentWaveOfferId) {
      console.log(`🌊 Wave System: Driver has pending offer ${currentState.currentWaveOfferId}`);
      pendingOfferInfo = {
        offerId: currentState.currentWaveOfferId,
        status: 'cancelled_by_driver_stop'
      };
      
      // ملاحظة: سيتم تحديث WaveOffers في الجزء 5 (Wave Management)
      // حالياً نقوم فقط بتنظيف currentWaveOfferId
    }

    // ============================================
    // الخطوة 4: تحديث WizzDriverLiveState
    // ============================================
    const now = new Date().toISOString();
    
    await guardedStopWrite(new UpdateCommand({
      TableName: DRIVER_LIVE_STATE_TABLE,
      Key: { driverId },
      UpdateExpression: `
        SET isSearching = :false,
            #status = :offline,
            isActive = :inactive,
            searchStoppedAt = :now,
            lastUpdated = :now,
            currentWaveOfferId = :null,
            searchPushDeviceId = :null,
            stopReason = :reason
      `,
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: {
        ':false': false,
        ':offline': 'offline',
        ':inactive': false,
        ':now': now,
        ':null': null,
        ':reason': 'manual_stop'
      }
    }));

    console.log(`✅ Driver ${driverId} stopped searching successfully`);
    if (pendingOfferInfo) {
      console.log(`   🌊 Cleared pending offer: ${pendingOfferInfo.offerId}`);
    }

    // ============================================
    // الخطوة 5: الرد للتطبيق
    // ============================================
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        message: 'تم إيقاف البحث عن الطلبات',
        data: {
          searchDuration: currentState.searchStartedAt 
            ? Math.floor((new Date(now) - new Date(currentState.searchStartedAt)) / 1000) 
            : 0,
          hadPendingOffer: !!pendingOfferInfo,
          stoppedAt: now
        }
      })
    };

  } catch (error) {
    if (['TransactionCanceledException','ConditionalCheckFailedException'].includes(error.name)) {
      return {statusCode:409,headers,body:JSON.stringify({success:false,message:'تغيرت حالة الطلب أثناء الإيقاف. حدّث الحالة وحاول مجددًا.'})};
    }
    console.error('❌ Error in stop-searching:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ 
        success: false, 
        message: 'حدث خطأ في إيقاف البحث',
        error: error.message 
      })
    };
  }
}

/**
 * ✨ Update driver location during active searching
 * POST /driver/update-location
 * Body: { lat: number, lng: number }
 * 
 * تحديث موقع السائق أثناء البحث عن الطلبات
 * يعيد حساب current_work_region_id إذا انتقل السائق لمنطقة جديدة
 */
async function updateLocation(driverId, body, headers) {
 try {
  const {lat,lng}=body||{};
  if(typeof lat!=='number'||!Number.isFinite(lat)||Math.abs(lat)>90||typeof lng!=='number'||!Number.isFinite(lng)||Math.abs(lng)>180)return {statusCode:400,headers,body:JSON.stringify({success:false,message:'إحداثيات الموقع غير صالحة'})};
  const [liveResult,profileResult]=await Promise.all([
   dynamodb.send(new GetCommand({TableName:DRIVER_LIVE_STATE_TABLE,Key:{driverId},ConsistentRead:true})),
   dynamodb.send(new GetCommand({TableName:DRIVERS_TABLE,Key:{driverId},ConsistentRead:true}))
  ]);
  const live=liveResult.Item,driver=profileResult.Item;
  if(!live||!driver)return {statusCode:404,headers,body:JSON.stringify({success:false,message:'لم تُعثر على حالة السائق'})};
  if(!live.currentOrderId&&live.status!=='busy'&&live.isSearching===true&&live.searchPushDeviceId&&live.searchPushDeviceId!==body.offerDeviceId)
    return {statusCode:409,headers,body:JSON.stringify({success:false,code:'SEARCH_DEVICE_CHANGED',message:'البحث نشط على جهاز آخر.'})};
  const busy=live.currentOrderId!=null||(live.activeOrdersCount??0)!==0||live.status==='busy';
  const now=new Date().toISOString(),vehicles=require('./driver-vehicles-308');
  const guard=vehicles.fence(DRIVER_LIVE_STATE_TABLE,{driverId},live,['driverId','status','isActive','isSearching','currentOrderId','activeOrdersCount','searchPushDeviceId']).ConditionCheck;
  const names={...guard.ExpressionAttributeNames,'#lat':'lat','#lng':'lng','#observed':'locationUpdatedAt','#updated':'lastUpdated'},values={...guard.ExpressionAttributeValues,':lat':lat,':lng':lng,':now':now};
  const sets=['#lat=:lat','#lng=:lng','#observed=:now','#updated=:now'];
  let region=null,scope=null,stopped=false;
  if(!busy){
   region=await determineRegionFromCoordinates(lat,lng,driver);
   scope=region?await checkDriverRegionPermission(driver,region.region_id,{lat,lng}):{allowed:false,code:'DRIVER_REGION_POSITION_MISMATCH',guards:[]};
   const allowed=scope.allowed;
   for(const [key,value]of Object.entries({current_work_region_id:region?.region_id??null,allowed_region_ids:allowed?[region.region_id]:[],allowed_region_ids_priority0:allowed?[region.region_id]:[],allowed_region_ids_priority1:[]})){
    names['#r'+key]=key;values[':r'+key]=value;sets.push('#r'+key+'=:r'+key);
   }
   if(!allowed&&(live.isSearching===true||live.status==='available')){
    stopped=true;
    for(const [key,value]of Object.entries({isSearching:false,isActive:false,status:'offline',searchStoppedAt:now,stopReason:scope.code})){
     names['#stop'+key]=key;values[':stop'+key]=value;sets.push('#stop'+key+'=:stop'+key);
    }
   }
  }
  const transaction=[...(!busy?[vehicles.fence(DRIVERS_TABLE,{driverId},driver),...(scope?.allowed?scope.guards:[])]:[]),
   {Update:{...guard,UpdateExpression:'SET '+sets.join(','),ExpressionAttributeNames:names,ExpressionAttributeValues:values}}];
  const tracked=busy&&typeof body.orderId==='string'&&body.orderId===live.currentOrderId&&typeof body.accuracy==='number'&&Number.isFinite(body.accuracy)&&body.accuracy>=0&&body.accuracy<=100&&typeof body.heading==='number'&&Number.isFinite(body.heading)&&body.heading>=0&&body.heading<360&&Number.isFinite(Date.parse(body.observedAt))&&Date.now()-Date.parse(body.observedAt)<=30000&&Date.parse(body.observedAt)<=Date.now()+5000;
  if(tracked){names['#trip']='tripLocation438';values[':trip']={orderId:body.orderId,lat,lng,accuracy:body.accuracy,heading:body.heading,observedAt:body.observedAt};sets.push('#trip=:trip');transaction[transaction.length-1].Update.UpdateExpression='SET '+sets.join(',');}
  await dynamodb.send(new TransactWriteCommand({TransactItems:transaction}));
  if(tracked){const {LambdaClient,InvokeCommand}=require('@aws-sdk/client-lambda');await new LambdaClient({region:'us-east-1'}).send(new InvokeCommand({FunctionName:'WizzUser-WebSocketSendUpdate-staging',InvocationType:'Event',Payload:Buffer.from(JSON.stringify({source:'wizz.driver-location-438',schemaVersion:1,driverId,orderId:body.orderId}))}));}
  return {statusCode:stopped?403:200,headers,body:JSON.stringify({success:!stopped,location_updated:true,region_changed:!busy&&live.current_work_region_id!==region?.region_id,searching_stopped:stopped,
   ...(stopped?{code:scope.code}:{}),message:busy?'تم تحديث موقع الطلب الجاري':stopped?'أُوقف استقبال الطلبات الجديدة لأن الموقع خارج نطاق العمل المسموح أو المنطقة غير متاحة':'تم تحديث الموقع',
   data:{current_work_region:region?{id:region.region_id,name:region.region_name}:null}})};
 } catch(error){
  const conflict=['TransactionCanceledException','ConditionalCheckFailedException'].includes(error.name);
  return {statusCode:conflict?409:503,headers,body:JSON.stringify({success:false,message:conflict?'تغيرت حالة السائق أثناء تحديث الموقع. ستُعاد المحاولة.':'تعذر التحقق من نطاق العمل الآن. حاول مجددًا.'})};
 }
}

/**
 * 🗺️ تحديد المنطقة من الإحداثيات باستخدام H3 Geospatial Index
 */
async function determineRegionFromCoordinates(lat, lng, driver) {
 if(typeof lat!=='number'||!Number.isFinite(lat)||typeof lng!=='number'||!Number.isFinite(lng))return null;
 const locate=require('./driver-region-locator-311').createDriverRegionLocator311({db:dynamodb,GetCommand,QueryCommand,
  tables:{regions:process.env.REGIONS_BASE_TABLE||'WizzCentral_Regions',derived:REGIONS_TABLE,index:REGION_INDEX_TABLE}});
 const match=await locate({latitude:lat,longitude:lng});
 if(!match)return null;
 const hierarchy=await getRegionFullHierarchy(match.regionId);
 if(!hierarchy||hierarchy.region_level!==3)return null;
 return {...hierarchy,is_active:true};
}

/**
 * 📍 Find nearest region by distance (fallback when H3 fails)
 */
async function findNearestRegionByDistance(lat, lng) {
  try {
    console.log(`🔍 Scanning RegionIndex for nearest region to (${lat}, ${lng})...`);
    
    // Get all level-3 regions (neighborhoods)
    const result = await dynamodb.send(new ScanCommand({
      TableName: REGION_INDEX_TABLE,
      FilterExpression: '#level = :level',
      ExpressionAttributeNames: {
        '#level': 'level'
      },
      ExpressionAttributeValues: {
        ':level': 3
      },
      ProjectionExpression: 'regionId,region_name,center_lat,center_lng'
    }));
    
    if (!result.Items || result.Items.length === 0) {
      return null;
    }
    
    // Calculate distances
    const regionsWithDistance = result.Items.map(item => {
      const distance = calculateDistance(
        lat, lng,
        parseFloat(item.center_lat),
        parseFloat(item.center_lng)
      );
      return { ...item, distance };
    });
    
    // Sort by distance and get closest
    regionsWithDistance.sort((a, b) => a.distance - b.distance);
    const nearest = regionsWithDistance[0];
    
    console.log(`✅ Nearest region: ${nearest.region_name} (${nearest.regionId}) - ${nearest.distance.toFixed(2)}km away`);
    
    // Get full hierarchy
    return await getRegionFullHierarchy(nearest.regionId);
    
  } catch (error) {
    console.error('❌ Error in findNearestRegionByDistance:', error);
    return null;
  }
}

/**
 * 🏛️ الحصول على التسلسل الهرمي الكامل للمنطقة
 * (ناحية ← قضاء ← محافظة)
 */
async function getRegionFullHierarchy(regionId) {
  try {
    if (!regionId) return null;

    // جلب المنطقة الأساسية (level 3 = ناحية)
    const regionResult = await dynamodb.send(new GetCommand({
      TableName: REGIONS_TABLE,
      Key: { regionId: regionId }
    }));

    if (!regionResult.Item) {
      console.warn(`⚠️ Region ${regionId} not found in RegionsDerived table`);
      return null;
    }

    const region = regionResult.Item;
    const districtId = region.parent_id;

    // التحقق من أن المنطقة نشطة
    const effectiveIsActiveRaw =
      region.effective_is_active ??
      region.effective?.isActive ??
      region.effective?.is_active ??
      region.is_active ??
      region.isActive;

    const isActive = (() => {
      if (effectiveIsActiveRaw === undefined || effectiveIsActiveRaw === null) {
        console.warn(
          `⚠️ Region ${regionId} missing isActive field (effective_is_active/effective.isActive). Defaulting to active.`
        );
        return true;
      }

      if (effectiveIsActiveRaw === 1 || effectiveIsActiveRaw === '1' || effectiveIsActiveRaw === true || effectiveIsActiveRaw === 'true') {
        return true;
      }

      if (effectiveIsActiveRaw === 0 || effectiveIsActiveRaw === '0' || effectiveIsActiveRaw === false || effectiveIsActiveRaw === 'false') {
        return false;
      }

      return Boolean(effectiveIsActiveRaw);
    })();
    
    // ⚠️ لا نرجع null عند is_active = false
    // بل نرجع البيانات مع is_active: false لكي يعطي startSearching رسالة واضحة
    if (!isActive) {
      console.warn(`⚠️ Region ${region.name || region.name_ar} is not active - will return data with is_active=false`);
    }

    // جلب معلومات القضاء (level 2)
    let districtName = 'غير محدد';
    let governorateId = null;
    let governorateName = 'غير محدد';

    if (districtId) {
      const districtResult = await dynamodb.send(new GetCommand({
        TableName: REGIONS_TABLE,
        Key: { regionId: districtId }
      }));

      if (districtResult.Item) {
        const district = districtResult.Item;
        districtName = district.name || district.name_ar || 'غير محدد';
        governorateId = district.parent_id;

        // جلب معلومات المحافظة (level 1)
        if (governorateId) {
          const governorateResult = await dynamodb.send(new GetCommand({
            TableName: REGIONS_TABLE,
            Key: { regionId: governorateId }
          }));

          if (governorateResult.Item) {
            governorateName = governorateResult.Item.name || governorateResult.Item.name_ar || 'غير محدد';
          }
        }
      }
    }

    return {
      region_id: regionId,
      region_name: region.name || region.name_ar || 'غير محدد',
      region_level: region.level || 3, // ← إضافة Level
      district_id: districtId,
      district_name: districtName,
      governorate_id: governorateId,
      governorate_name: governorateName,
      is_active: isActive
    };

  } catch (error) {
    console.error('❌ Error getting full region hierarchy:', error);
    return null;
  }
}

/**
 * 🏛️ الحصول على التسلسل الهرمي للمنطقة (القضاء والمحافظة)
 * @deprecated Use getRegionFullHierarchy instead
 */
async function getRegionHierarchy(districtId) {
  try {
    if (!districtId) return null;

    // البحث عن القضاء (level 2)
    const districtResult = await dynamodb.send(new GetCommand({
      TableName: REGIONS_TABLE,
      Key: { regionId: districtId }
    }));

    if (!districtResult.Item) {
      console.warn(`⚠️ District ${districtId} not found`);
      return null;
    }

    const district = districtResult.Item;
    const governorateId = district.parent_id;

    if (!governorateId) {
      return {
        district_name: district.name || district.name_ar,
        governorate_id: null,
        governorate_name: null
      };
    }

    // البحث عن المحافظة (level 1)
    const governorateResult = await dynamodb.send(new GetCommand({
      TableName: REGIONS_TABLE,
      Key: { regionId: governorateId }
    }));

    return {
      district_name: district.name || district.name_ar,
      governorate_id: governorateId,
      governorate_name: governorateResult.Item 
        ? (governorateResult.Item.name || governorateResult.Item.name_ar)
        : 'غير محدد'
    };

  } catch (error) {
    console.error('❌ Error getting region hierarchy:', error);
    return null;
  }
}

/**
 * 🔐 فحص صلاحية السائق للعمل في المنطقة
 */
async function checkDriverRegionPermission(driver, targetRegionId, point) {
 const access=require('./driver-work-region-311').create({db:dynamodb,GetCommand});
 const scope=await access.check(driver,targetRegionId,targetRegionId,1,point);
 return {...scope,suggestion:'يمكنك العمل في منطقة عملك المعتمدة والمناطق المجاورة المسموحة والمفتوحة فقط'};
}

/**
 * 📏 حساب المسافة بين نقطتين (Haversine formula)
 */
function calculateDistance(lat1, lng1, lat2, lng2) {
  const R = 6371; // نصف قطر الأرض بالكيلومتر
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function toRad(degrees) {
  return degrees * (Math.PI / 180);
}

// ============================================================================
// 🗺️ MAP DATA ENDPOINT - Stores, Regions, Hot Stores
// ============================================================================

// In-memory cache for map data
const mapDataCache = new Map();
const CACHE_TTL = {
  neighbors: 60 * 60 * 1000,      // 1 hour for region neighbors
  stores: 20 * 1000,              // 20 seconds for stores list - shorter than frontend polling (30s)
  hotScores: 30 * 1000            // 30 seconds for hot scores
};

/**
 * 🗺️ Get map data for driver home screen
 * GET /driver/map-data?lat=32.0018&lng=44.3449
 * 
 * Returns:
 * - current_work_region (from GPS)
 * - neighbor_regions (Priority 0 & 1)
 * - nearby_stores (from current + neighbors)
 * - hot_stores (calculated from orders)
 */
async function getMapData(driverId, queryParams, headers) {
  const startTime = Date.now();
  console.log('🗺️ === Get Map Data ===');
  console.log('   Driver ID:', driverId);
  console.log('   Query params:', JSON.stringify(queryParams));

  try {
    // 1️⃣ Validate input
    const lat = parseFloat(queryParams.lat);
    const lng = parseFloat(queryParams.lng);

    if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          success: false,
          message: 'Invalid coordinates',
          error: 'lat and lng parameters are required'
        })
      };
    }

    console.log(`   📍 Location: ${lat}, ${lng}`);

    // 2️⃣ Determine current work region from GPS
    const regionInfo = await determineRegionFromCoordinates(lat, lng, null);
    
    if (!regionInfo || !regionInfo.region_id) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({
          success: false,
          message: 'لا يمكن تحديد المنطقة من موقعك الحالي',
          error: 'Region not found for coordinates'
        })
      };
    }

    const currentRegionId = regionInfo.region_id;
    console.log(`   🎯 Current region: ${regionInfo.region_name} (${currentRegionId})`);

    // 3️⃣ Get neighbor regions (Priority 0 & 1) with caching
    const neighborRegions = await getNeighborRegionsWithCache(currentRegionId);
    console.log(`   🔗 Found ${neighborRegions.length} neighbor regions`);

    // 4️⃣ Build list of region IDs to query stores from
    // Include current region + its children + neighbors
    const childRegions = await getChildRegions(currentRegionId);
    console.log(`   👶 Found ${childRegions.length} child regions for ${currentRegionId}`);
    
    const regionIdsToQuery = [
      currentRegionId,
      ...childRegions.map(c => c.regionId),
      ...neighborRegions.map(n => n.neighbor_region_id)
    ];
    
    // TEMPORARY FIX: Also include known child region until parent-index permissions are fixed
    if (currentRegionId === 'Rmhvc7snfyul1f' && !regionIdsToQuery.includes('Rmhvcpnn3iy5f1')) {
      regionIdsToQuery.push('Rmhvcpnn3iy5f1'); // Al-Manathirah Center
      console.log(`   🔧 Temporarily added known child region Rmhvcpnn3iy5f1`);
    }
    
    console.log(`   📋 Querying stores from ${regionIdsToQuery.length} regions`);

    // 5️⃣ Get stores from these regions with caching
    const stores = await getStoresFromRegionsWithCache(regionIdsToQuery, lat, lng);
    console.log(`   🏪 Found ${stores.length} stores`);

    // 6️⃣ Calculate hot scores (simple version - count waiting orders)
    // Live pickup activity is fetched separately through authenticated map-activity.
    for (const store of stores) {store.is_hot=false;store.hot_score=0;store.waiting_orders_count=null;}

    // 7️⃣ Build response
    const response = {
      success: true,
      map_tools: await require('./driver-map-settings-329').readPolicy(dynamodb,GetCommand).catch(()=>null),
      timestamp: new Date().toISOString(),
      processing_time_ms: Date.now() - startTime,
      current_work_region: {
        id: currentRegionId,
        name: regionInfo.region_name,
        level: regionInfo.level,
        parent_id: regionInfo.parent_id,
        district_name: regionInfo.district_name,
        governorate_id: regionInfo.governorate_id,
        governorate_name: regionInfo.governorate_name
      },
      neighbor_regions: neighborRegions.map(n => ({
        id: n.neighbor_region_id,
        name: n.neighbor_region_name,
        priority: n.expansion_priority,
        distance_km: parseFloat(n.shared_boundary_km || 0).toFixed(1)
      })),
      nearby_stores: stores,
      summary: {
        total_stores: stores.length,
        hot_stores: stores.filter(s => s.is_hot).length,
        open_stores: stores.filter(s => s.is_open).length,
        region_coverage_km: calculateRegionCoverageKm(stores, lat, lng)
      }
    };

    console.log(`✅ Map data ready in ${Date.now() - startTime}ms`);
    console.log(`   📊 Summary: ${response.summary.total_stores} stores, ${response.summary.hot_stores} hot`);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(response)
    };

  } catch (error) {
    console.error('❌ Error in getMapData:', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        success: false,
        message: 'حدث خطأ في جلب بيانات الخريطة',
        error: error.message
      })
    };
  }
}

/**
 * 👶 Get child regions (sub-neighborhoods within a district)
 */
async function getChildRegions(parentRegionId) {
  try {
    console.log(`   🔍 Fetching child regions for ${parentRegionId}...`);
    
    const result = await dynamodb.send(new QueryCommand({
      TableName: REGIONS_TABLE,
      IndexName: 'parent-index',
      KeyConditionExpression: 'parent_id = :parentId',
      FilterExpression: 'effective_is_active = :active',
      ExpressionAttributeValues: {
        ':parentId': parentRegionId,
        ':active': 1
      },
      ProjectionExpression: 'regionId,#n,#level',
      ExpressionAttributeNames: {
        '#n': 'name',
        '#level': 'level'
      }
    }));
    
    const children = result.Items || [];
    console.log(`   ✅ Found ${children.length} active child regions`);
    
    return children;
    
  } catch (error) {
    console.error('❌ Error fetching child regions:', error);
    return [];
  }
}

/**
 * 🌍 Calculate allowed regions for Wave System
 * Returns Priority 0 (same region) and Priority 1 (neighbors)
 * Used at start-searching and when region changes
 */
async function calculateAllowedRegions(currentRegionId) {
  try {
    console.log(`   🔍 Calculating allowed regions for ${currentRegionId}...`);
    
    // Query RegionNeighbors for Priority 0 & 1
    const result = await dynamodb.send(new QueryCommand({
      TableName: REGION_NEIGHBORS_TABLE,
      IndexName: 'source-region-index',
      KeyConditionExpression: 'source_region_id = :regionId',
      FilterExpression: 'expansion_priority IN (:p0, :p1)',
      ExpressionAttributeValues: {
        ':regionId': currentRegionId,
        ':p0': 0,  // Priority 0 (same region)
        ':p1': 1   // Priority 1 (nearby regions)
      }
    }));

    const neighbors = result.Items || [];
    console.log(`   ✅ Found ${neighbors.length} neighbors (Priority 0 & 1)`);

    // Separate by priority
    const priority0 = neighbors
      .filter(n => n.expansion_priority === 0)
      .map(n => n.target_region_id);
    
    const priority1 = neighbors
      .filter(n => n.expansion_priority === 1)
      .map(n => n.target_region_id);

    // Add current region to priority0
    priority0.push(currentRegionId);

    // Combine all (with deduplication)
    const all = [...new Set([...priority0, ...priority1])];

    console.log(`   📊 Allowed regions breakdown:`);
    console.log(`      - Priority 0: ${priority0.length} regions`);
    console.log(`      - Priority 1: ${priority1.length} regions`);
    console.log(`      - Total: ${all.length} regions`);

    return {
      all,
      priority0,
      priority1
    };

  } catch (error) {
    console.error('❌ Error calculating allowed regions:', error);
    // Fallback: only current region
    return {
      all: [currentRegionId],
      priority0: [currentRegionId],
      priority1: []
    };
  }
}

/**
 * 📊 Get driver metrics snapshot for Wave System
 * Reads from WizzDriverPerformanceMetrics and returns snapshot
 */
async function getDriverMetricsSnapshot(driverId) {
  try {
    console.log(`   📊 ========================================`);
    console.log(`   📊 Fetching metrics snapshot for driver ${driverId}...`);
    console.log(`   📊 Table: ${DRIVER_PERFORMANCE_METRICS_TABLE}`);
    console.log(`   📊 PK: DRIVER#${driverId}`);
    console.log(`   📊 SK: METRICS`);
    
    const result = await dynamodb.send(new GetCommand({
      TableName: DRIVER_PERFORMANCE_METRICS_TABLE,
      Key: { 
        PK: `DRIVER#${driverId}`,
        SK: 'METRICS'
      }
    }));

    console.log(`   📊 DynamoDB Response received`);
    console.log(`   📊 result.Item exists: ${!!result.Item}`);
    console.log(`   📊 Full result.Item:`, JSON.stringify(result.Item, null, 2));

    const metrics = result.Item;

    if (!metrics) {
      console.log('   ⚠️ ========================================');
      console.log('   ⚠️ NO METRICS FOUND - USING DEFAULTS');
      console.log(`   ⚠️ Searched for: PK=DRIVER#${driverId}, SK=METRICS`);
      console.log('   ⚠️ ========================================');
      return {
        acceptanceRate: 0,
        completionRate: 0,
        responseRate: 0,
        consecutiveRejections: 0,
        totalOffersWindow: 0,
        totalTrips: 0
      };
    }
    
    console.log('   ✅ ========================================');
    console.log('   ✅ METRICS FOUND SUCCESSFULLY!');
    console.log('   ✅ Raw metrics data:', {
      acceptanceRate: metrics.acceptanceRate,
      completionRate: metrics.completionRate,
      responseRate: metrics.responseRate,
      consecutiveRejections: metrics.consecutiveRejections,
      totalOffersLast100: metrics.totalOffersLast100,
      totalTrips: metrics.totalTrips
    });

    const snapshot = {
      acceptanceRate: metrics.acceptanceRate || 0,
      completionRate: metrics.completionRateStatus && metrics.completionRateStatus !== 'AVAILABLE' ? null : (metrics.completionRate || 0),
      completionRateStatus: metrics.completionRateStatus || null,
      responseRate: metrics.responseRate || 0,
      consecutiveRejections: metrics.consecutiveRejections || 0,
      totalOffersWindow: metrics.totalOffersLast100 || 0,
      totalTrips: metrics.totalTrips || 0
    };

    console.log(`   ✅ Final snapshot object:`, snapshot);
    console.log('   ✅ ========================================');
    return snapshot;

  } catch (error) {
    console.error('   ❌ ========================================');
    console.error('   ❌ EXCEPTION IN getDriverMetricsSnapshot!');
    console.error('   ❌ Error:', error);
    console.error('   ❌ Error name:', error.name);
    console.error('   ❌ Error message:', error.message);
    console.error('   ❌ Error stack:', error.stack);
    console.error('   ❌ ========================================');
    // Return defaults on error
    return {
      acceptanceRate: 0,
      completionRate: 0,
      responseRate: 0,
      consecutiveRejections: 0,
      totalOffersWindow: 0,
      totalTrips: 0
    };
  }
}

/**
 * 🔗 Get neighbor regions with caching
 */
async function getNeighborRegionsWithCache(regionId) {
  const cacheKey = `neighbors_${regionId}`;
  const cached = mapDataCache.get(cacheKey);

  if (cached && (Date.now() - cached.timestamp < CACHE_TTL.neighbors)) {
    console.log('   💾 Using cached neighbor regions');
    return cached.data;
  }

  console.log('   🔍 Fetching neighbor regions from DynamoDB...');

  try {
    // Use source-region-index GSI to query neighbors
    const result = await dynamodb.send(new QueryCommand({
      TableName: REGION_NEIGHBORS_TABLE,
      IndexName: 'source-region-index',
      KeyConditionExpression: 'source_region_id = :sourceId',
      FilterExpression: 'expansion_priority IN (:p0, :p1)',
      ExpressionAttributeValues: {
        ':sourceId': regionId,
        ':p0': 0,
        ':p1': 1
      }
    }));

    const neighbors = result.Items || [];
    console.log(`   ✅ Found ${neighbors.length} neighbors (Priority 0 & 1)`);

    // Cache the result
    mapDataCache.set(cacheKey, {
      data: neighbors,
      timestamp: Date.now()
    });

    return neighbors;

  } catch (error) {
    console.error('❌ Error fetching neighbors:', error);
    console.error('   Error details:', error.message);
    return [];
  }
}

/**
 * 🏪 Get stores from regions with caching
 * Note: Cache stores RAW data from DynamoDB, not processed/filtered results
 */
async function getStoresFromRegionsWithCache(regionIds, driverLat, driverLng) {
  // Cache key based on regions (not including lat/lng since we filter by distance later)
  const cacheKey = `stores_raw_${regionIds.sort().join('_')}`;
  const cached = mapDataCache.get(cacheKey);

  let rawStores;
  
  if (cached && (Date.now() - cached.timestamp < CACHE_TTL.stores)) {
    console.log('   💾 Using cached stores data');
    rawStores = cached.data;
  } else {
    console.log('   🔍 Fetching stores from DynamoDB...');

    try {
      const BUSINESSES_TABLE = 'WhizzMerchants_Businesses';
      
      // ✅ Use Scan with filter - فقط المطاعم النشطة (بدون فلترة acceptingOrders)
      // نريد أن نرى جميع المطاعم (مفتوح/مغلق/مشغول) لإعطاء السائق صورة كاملة
      const result = await dynamodb.send(new ScanCommand({
        TableName: BUSINESSES_TABLE,
        FilterExpression: 'isActive = :active AND #status = :approvedStatus',
        ExpressionAttributeNames: {
          '#status': 'status'
        },
        ExpressionAttributeValues: {
          ':active': true,
          ':approvedStatus': 'approved'  // فقط المطاعم المعتمدة
        }
      }));

      const allStores = result.Items || [];
      console.log(`   📦 Fetched ${allStores.length} total active stores`);
      
      // 🔍 Debug: عرض acceptingOrders لكل مطعم
      allStores.forEach(store => {
        console.log(`   📊 ${store.businessName}: acceptingOrders=${store.acceptingOrders}, type=${typeof store.acceptingOrders}`);
      });

      // Filter by regionId (if regionIds are valid)
      if (regionIds.length > 0 && regionIds.every(id => id && id.trim().length > 0)) {
        rawStores = allStores.filter(store => 
          regionIds.includes(store.regionId)
        );
        console.log(`   ✅ ${rawStores.length} stores match regions ${regionIds.join(', ')}`);
      } else {
        // Fallback: use all stores if region filtering fails
        console.log(`   ⚠️ Invalid regionIds, using all ${allStores.length} stores`);
        rawStores = allStores;
      }

      // Cache the RAW filtered data (not processed)
      mapDataCache.set(cacheKey, {
        data: rawStores,
        timestamp: Date.now()
      });

    } catch (error) {
      console.error('❌ Error fetching stores:', error);
      console.error('   Error details:', error.message);
      return [];
    }
  }

  // Always filter by distance and process (never cache this step)
  return await filterStoresByDistance(rawStores, driverLat, driverLng, 20);
}

/**
 * 📏 Filter stores by distance from driver
 * Uses Haversine formula for accurate distance calculation
 */
async function filterStoresByDistance(stores, driverLat, driverLng, maxDistanceKm) {
  // First, calculate distances and filter
  const storesWithDistance = stores
    .filter(store => store.latitude && store.longitude)
    .map(store => {
      // حساب المسافة الدقيقة باستخدام Haversine formula
      const distance = calculateDistance(
        driverLat,
        driverLng,
        parseFloat(store.latitude),
        parseFloat(store.longitude)
      );

      return {
        ...store,
        distance_km: parseFloat(distance.toFixed(2))
      };
    })
    .filter(store => store.distance_km <= maxDistanceKm);
  
  // ✅ Then, check status for each store in parallel
  const storePromises = storesWithDistance.map(async store => {
    // ✅ فحص حالة المطعم بشكل صحيح (async)
    const isOpen = await checkIfStoreOpen(store);
    
    return {
      store_id: store.businessId,
      name: store.businessName,
      category: store.businessType || 'restaurant',
      lat: parseFloat(store.latitude),
      lng: parseFloat(store.longitude),
      address: extractRealAddress(store), // ✅ العنوان الحقيقي من DynamoDB
      region_id: store.regionId,
      distance_km: store.distance_km, // ✅ المسافة المحسوبة بدقة
      is_open: isOpen, // ✅ حالة حقيقية من ساعات العمل + acceptingOrders
      is_hot: false, // Will be enriched with real data
      hot_score: 0,
      waiting_orders_count: 0, // Will be enriched with real data
      photo_url: store.businessPhotoUrl || null,
      // ✅ حقول جديدة للحالة الفعلية
      accepting_orders: store.acceptingOrders !== false, // حالة قبول الطلبات
      online_status: determineOnlineStatus(store),
      is_core_region: store.expansion_priority === 0, // منطقة أساسية
      working_hours: store.workingHours || null,
    };
  });
  
  // ✅ Wait for all status checks to complete
  return await Promise.all(storePromises);
}

/**
 * 🔥 Enrich stores with hot scores based on real waiting orders
 */
async function enrichStoresWithHotScores(stores) {
  console.log(`   🔥 Calculating hot scores for ${stores.length} stores...`);
  
  let hotCount = 0;
  
  for (const store of stores) {
    try {
      // Get waiting orders count from WizzOrders table
      const waitingOrders = await getWaitingOrdersCount(store.store_id);
      
      // Calculate hot score based on waiting orders
      store.waiting_orders_count = waitingOrders;
      store.hot_score = calculateHotScore(waitingOrders);
      store.is_hot = store.hot_score > 0;
      
      if (store.is_hot) {
        hotCount++;
        console.log(`      🔥 ${store.name}: ${waitingOrders} orders → score ${store.hot_score}`);
      }
    } catch (error) {
      console.error(`   ⚠️ Failed to get orders for ${store.name}:`, error.message);
      // Keep default values (is_hot: false, hot_score: 0)
    }
  }
  
  console.log(`   ✅ Found ${hotCount} hot stores out of ${stores.length}`);
}

/**
 * 📊 Calculate hot score based on waiting orders count
 * 
 * Score ranges:
 * - 0 orders: score 0 (no glow)
 * - 1-2 orders: score 1-4 (orange glow)
 * - 3-5 orders: score 5-9 (light red glow)
 * - 6+ orders: score 10+ (strong red glow)
 */
function calculateHotScore(waitingOrders) {
  if (waitingOrders === 0) return 0;
  if (waitingOrders <= 2) return waitingOrders * 2; // 2, 4
  if (waitingOrders <= 5) return 5 + waitingOrders; // 8, 9, 10
  return 10 + waitingOrders; // 16, 17, 18...
}

/**
 * 📦 Get count of waiting orders for a specific business
 * 
 * Queries WizzOrders table using GSI_StoreStatus index
 * Counts orders with status: pending, confirmed, preparing, ready
 */
async function getWaitingOrdersCount(businessId) {
  const waitingStatuses = ['pending', 'confirmed', 'preparing', 'ready'];
  let totalCount = 0;
  
  try {
    // Query each status + bucket separately.
    // Expected storeStatus format: businessId#status#b0..b9
    const buckets = ['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9'];

    for (const status of waitingStatuses) {
      for (const bucket of buckets) {
        const storeStatusValue = `${businessId}#${status}#${bucket}`;

        const result = await dynamodb.send(new QueryCommand({
          TableName: ORDERS_TABLE,
          IndexName: 'GSI_StoreStatus',
          KeyConditionExpression: 'storeStatus = :storeStatusValue',
          ExpressionAttributeValues: {
            ':storeStatusValue': { S: storeStatusValue }
          },
          Select: 'COUNT'
        }));

        totalCount += result.Count || 0;
      }
    }
    
    return totalCount;
  } catch (error) {
    console.error(`Error querying orders for ${businessId}:`, error.message);
    return 0;
  }
}

/**
 * 🏢 Extract real address from store data
 * Handles both old format (district/street/city) and new format (address object)
 */
function extractRealAddress(store) {
  // Try new format first (address object from DynamoDB)
  if (store.address && typeof store.address === 'object') {
    const addr = store.address;
    
    // If fullAddress exists, use it
    if (addr.fullAddress) {
      return addr.fullAddress;
    }
    
    // Otherwise, build from components
    const parts = [];
    if (addr.street) parts.push(addr.street);
    if (addr.district) parts.push(addr.district);
    if (addr.city) parts.push(addr.city);
    if (addr.governorate) parts.push(addr.governorate);
    
    if (parts.length > 0) {
      return parts.join('، ');
    }
  }
  
  // Fallback to old format (flat fields)
  const parts = [];
  if (store.street) parts.push(store.street);
  if (store.district) parts.push(store.district);
  if (store.city) parts.push(store.city);
  
  return parts.length > 0 ? parts.join('، ') : 'عنوان غير محدد';
}

/**
 * 🟢 Determine online status of store
 * Returns: 'online', 'offline', or 'busy'
 */
function determineOnlineStatus(store) {
  // Check if store has isOnline field
  if (store.isOnline) {
    return store.isOnline; // 'online', 'offline', 'busy'
  }
  
  // Fallback: check acceptingOrders
  if (store.acceptingOrders === false) {
    return 'busy'; // Not accepting orders = busy
  }
  
  return 'online'; // Default to online if accepting orders
}

/**
 * ⏰ Check if store is open now
 * نظام محسّن مثل wizzuser - يتحقق من:
 * 1. acceptingOrders (من جدول Businesses) -> إذا false = مشغول
 * 2. ساعات العمل (من جدول WorkingHours مع isClosed) -> إذا خارج الأوقات أو isClosed = مغلق
 */
async function checkIfStoreOpen(store) {
  try {
    console.log(`   🔍 Checking status for ${store.businessName}:`);
    console.log(`   📊 Store data: acceptingOrders=${store.acceptingOrders}, isClosed=${store.isClosed}, isActive=${store.isActive}`);
    
    // 0. ✅ فحص isClosed من جدول Businesses أولاً (أولوية قصوى!)
    // هذا الحقل يتم تعديله من تطبيق التاجر
    if (store.isClosed === true) {
      console.log(`   🔒 ${store.businessName}: مغلق يدوياً من جدول Businesses (isClosed=true)`);
      return false; // مغلق تماماً
    }
    
    // 1. ✅ فحص acceptingOrders (من جدول WhizzMerchants_Businesses)
    // إذا acceptingOrders = false -> المطعم مشغول (لا يستقبل طلبات)
    if (store.acceptingOrders === false) {
      console.log(`   ⚠️ ${store.businessName}: مشغول (acceptingOrders=false)`);
      return false; // مشغول
    }
    
    console.log(`   🕐 Calling checkBusinessWorkingHours for ${store.businessId}...`);
    // 2. ✅ فحص ساعات العمل من جدول WhizzMerchants_BusinessWorkingHours
    const workingHoursStatus = await checkBusinessWorkingHours(store.businessId);
    console.log(`   ✅ Working hours status received:`, workingHoursStatus);
    
    // إذا كان هناك isClosed=true في جدول ساعات العمل -> مغلق
    if (workingHoursStatus.isClosed) {
      console.log(`   ⚠️ ${store.businessName}: مغلق يدوياً في WorkingHours (isClosed=true)`);
      return false; // مغلق يدوياً
    }
    
    // إذا كان خارج ساعات العمل -> مغلق
    if (!workingHoursStatus.isOpen) {
      console.log(`   ⚠️ ${store.businessName}: خارج ساعات العمل`);
      return false; // خارج ساعات العمل
    }
    
    // ✅ All checks passed - المطعم مفتوح ويستقبل طلبات
    console.log(`   ✅ ${store.businessName}: مفتوح ويستقبل طلبات`);
    return true;
    
  } catch (error) {
    console.error(`Error checking store status for ${store.businessName}:`, error);
    // في حالة الخطأ، نفترض المطعم مفتوح إذا كان acceptingOrders = true AND isClosed != true
    return store.acceptingOrders !== false && store.isClosed !== true;
  }
}

/**
 * 🕐 Query working hours from WhizzMerchants_BusinessWorkingHours table
 * Returns: { isOpen: boolean, isClosed: boolean, statusText: string }
 * 
 * Format من الجدول:
 * - opening: "09:00" (string)
 * - closing: "23:00" (string)  
 * - isClosed: true/false (boolean)
 * 
 * ✅ يستخدم Asia/Baghdad timezone للحصول على الوقت الصحيح
 */
async function checkBusinessWorkingHours(businessId) {
  try {
    // ✅ استخدام وقت بغداد (Asia/Baghdad = UTC+3)
    const now = new Date();
    const timezone = 'Asia/Baghdad';
    
    // ✅ الحصول على اليوم الحالي في توقيت بغداد
    const formatter = new Intl.DateTimeFormat('en-US', { 
      weekday: 'long',
      timeZone: timezone 
    });
    const currentWeekday = formatter.format(now);
    
    console.log(`   📅 Checking working hours for ${businessId} on ${currentWeekday} (Baghdad time)`);
    
    // ✅ Query جدول ساعات العمل - استخدام DocumentClient format
    const result = await dynamodb.send(new QueryCommand({
      TableName: 'WhizzMerchants_BusinessWorkingHours',
      KeyConditionExpression: 'businessId = :businessId AND weekday = :weekday',
      ExpressionAttributeValues: {
        ':businessId': businessId,  // ✅ DocumentClient format (not {S: ...})
        ':weekday': currentWeekday
      }
    }));
    
    if (!result.Items || result.Items.length === 0) {
      console.log(`   ⚠️ No working hours found for ${businessId} on ${currentWeekday}`);
      return { isOpen: true, isClosed: false, statusText: 'لا توجد ساعات عمل محددة' };
    }
    
    const workingHours = result.Items[0];
    console.log(`   📊 Working hours data:`, JSON.stringify(workingHours));
    console.log(`   🔍 isClosed value: ${workingHours.isClosed}, type: ${typeof workingHours.isClosed}`);
    
    // ✅ 1. تحقق من isClosed أولاً (الأولوية العليا)
    const isClosed = workingHours.isClosed === true;
    console.log(`   🎯 Final isClosed decision: ${isClosed}`);
    if (isClosed) {
      console.log(`   🔒 ${businessId}: مغلق يدوياً (isClosed=true)`);
      return { 
        isOpen: false, 
        isClosed: true, 
        statusText: 'مغلق يدوياً' 
      };
    }
    
    // ✅ 2. تحقق من أوقات الفتح والإغلاق
    const opening = workingHours.opening || '';
    const closing = workingHours.closing || '';
    
    console.log(`   🕐 Opening: ${opening}, Closing: ${closing}`);
    
    // إذا كانت الأوقات فارغة أو "closed" -> مغلق
    if (!opening || !closing || 
        opening === 'none' || closing === 'none' || 
        opening === 'closed' || closing === 'closed') {
      console.log(`   ⏰ ${businessId}: مغلق (لا توجد أوقات صالحة)`);
      return { 
        isOpen: false, 
        isClosed: false, 
        statusText: 'مغلق اليوم' 
      };
    }
    
    // ✅ 3. تحقق من الوقت الحالي ضمن ساعات العمل (باستخدام توقيت بغداد)
    // الحصول على الساعة والدقيقة الحالية في توقيت بغداد
    const timeFormatter = new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone
    });
    
    const baghdadTime = timeFormatter.format(now);
    const [currentHour, currentMinute] = baghdadTime.split(':').map(Number);
    const currentTime = currentHour * 60 + currentMinute;
    
    console.log(`   🕐 Current time in Baghdad: ${baghdadTime} (${currentTime} minutes)`);
    
    // Parse opening time
    const openingParts = opening.split(':');
    if (openingParts.length !== 2) {
      console.log(`   ⚠️ Invalid opening time format: ${opening}`);
      return { isOpen: false, isClosed: false, statusText: 'خطأ في صيغة الوقت' };
    }
    const [openHour, openMinute] = openingParts.map(Number);
    
    // Parse closing time
    const closingParts = closing.split(':');
    if (closingParts.length !== 2) {
      console.log(`   ⚠️ Invalid closing time format: ${closing}`);
      return { isOpen: false, isClosed: false, statusText: 'خطأ في صيغة الوقت' };
    }
    const [closeHour, closeMinute] = closingParts.map(Number);
    
    const openTime = openHour * 60 + openMinute;
    const closeTime = closeHour * 60 + closeMinute;
    
    console.log(`   📊 Working hours: ${opening} (${openTime} min) - ${closing} (${closeTime} min)`);
    
    // ✅ Handle case where closing time is after midnight (e.g., 22:00 - 02:00)
    let isOpen;
    if (closeTime < openTime) {
      // ✅ يعبر منتصف الليل: مفتوح إذا الوقت >= وقت الفتح أو الوقت <= وقت الإغلاق
      isOpen = currentTime >= openTime || currentTime < closeTime;
      console.log(`   🌙 Midnight crossing detected: ${opening}-${closing}`);
      console.log(`      Current time ${currentTime} >= ${openTime} OR < ${closeTime} = ${isOpen}`);
    } else {
      // ✅ حالة عادية: مفتوح إذا الوقت بين وقت الفتح والإغلاق
      isOpen = currentTime >= openTime && currentTime < closeTime;
      console.log(`   ☀️ Normal hours: ${opening}-${closing}`);
      console.log(`      ${currentTime} >= ${openTime} AND < ${closeTime} = ${isOpen}`);
    }
    
    console.log(`   ⏰ ${businessId}: ${opening}-${closing}, Baghdad time: ${baghdadTime}, isOpen: ${isOpen}`);
    console.log(`   ✅ FINAL RETURN: isOpen=${isOpen}, isClosed=false`);
    
    return {
      isOpen,
      isClosed: false,
      statusText: isOpen ? `مفتوح حتى ${closing}` : `يفتح في ${opening}`
    };
    
  } catch (error) {
    console.error(`❌ Error checking working hours for ${businessId}:`, error);
    console.error('   Stack:', error.stack);
    return { isOpen: true, isClosed: false, statusText: 'خطأ في فحص ساعات العمل' };
  }
}

/**
 * 🌍 Calculate distance between two coordinates using Haversine formula
 * Returns distance in kilometers with high accuracy
 * 
 * @param {number} lat1 - Latitude of first point
 * @param {number} lon1 - Longitude of first point
 * @param {number} lat2 - Latitude of second point
 * @param {number} lon2 - Longitude of second point
 * @returns {number} Distance in kilometers
 */
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth's radius in kilometers
  
  // Convert degrees to radians
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  
  const lat1Rad = lat1 * Math.PI / 180;
  const lat2Rad = lat2 * Math.PI / 180;
  
  // Haversine formula
  const a = 
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1Rad) * Math.cos(lat2Rad) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  
  const distance = R * c;
  
  return distance;
}

/**
 * 📐 Calculate region coverage in km
 */
function calculateRegionCoverageKm(stores, centerLat, centerLng) {
  if (stores.length === 0) return 0;

  const distances = stores.map(store => store.distance_km);
  return parseFloat(Math.max(...distances).toFixed(1));
}

/**
 * 🌊 Accept Wave Offer
 * Proxy request to WaveSystem_HandleDriverAccept Lambda
 */
async function acceptWaveOffer(driverId, body, corsHeaders, accessToken) {
  console.log('🌊 Accept Wave Offer called');
  console.log('Driver ID from token:', driverId);
  console.log('Request body:', JSON.stringify(body, null, 2));
  
  try {
    const { offerId, orderId, driverId: driverIdFromBody } = body;
    
    // Use driverId from body if token extraction failed
    const finalDriverId = driverId;
    
    console.log('Final Driver ID:', finalDriverId);
    
    if (!offerId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'Missing required field: offerId'
        })
      };
    }
    
    // Extract waveNumber from offerId: OFFER_orderId_driverId_W1 -> waveNumber = 1
    let extractedWaveNumber = 1; // Default
    try {
      const offerParts = offerId.split('_');
      const wavePart = offerParts.find(part => part.startsWith('W'));
      if (wavePart) {
        extractedWaveNumber = parseInt(wavePart.substring(1)) || 1;
        console.log(`📊 Extracted wave number from offerId: ${extractedWaveNumber}`);
      }
    } catch (parseError) {
      console.warn('⚠️ Could not extract wave number from offerId, using default: 1');
    }
    
    if (!finalDriverId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'Missing required field: driverId'
        })
      };
    }
    
    if (!orderId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'Missing required field: orderId'
        })
      };
    }
    
    const approval = await getDriverProfileItem(finalDriverId);
    if (process.env.DRIVER_APPROVED_PHOTO_REQUIRED === 'true' && !approval?.approvedProfilePhotoUrl) {
      return {statusCode:403,headers:corsHeaders,body:JSON.stringify({
        success:false,code:'DRIVER_APPROVED_PHOTO_REQUIRED',
        message:'ارفع صورة شخصية من شاشة المزيد وانتظر اعتمادها قبل قبول الطلبات.'
      })};
    }
    if (!isDriverApproved(approval) || (require('./driver-vehicles-308').enforce(approval) && !require('./driver-vehicles-308').eligibility(approval).eligible)) {
      return { statusCode: 403, headers: corsHeaders, body: JSON.stringify({
        success: false, code: 'DRIVER_NOT_VERIFIED',
        message: 'حسابك بانتظار تحقق الإدارة. لا يمكنك قبول الطلبات قبل الموافقة.'
      }) };
    }

    // ===== 💰 STEP 1: Get order details to calculate Hold amount =====
    console.log('📦 Fetching order details for Hold calculation...');
    const orderResult = await dynamodb.send(new GetCommand({
      TableName: ORDERS_TABLE,
      ConsistentRead: true,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      }
    }));
    
    if (!orderResult.Item) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'Order not found'
        })
      };
    }
    
    const order = orderResult.Item;
    if (['financialSnapshot','commercialPricing','financialAcceptance','financialOutcome','codFinancialEvidence'].some(k=>Object.prototype.hasOwnProperty.call(order,k))) {
      return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,
        code:'FINANCIAL_OFFER_REQUIRED',message:'يحتاج هذا الطلب إلى عرضه المالي المعتمد'})};
    }
    // Pinned cycles must not enter the old pre-hold/automatic-release wrapper.
    const pinnedJob=await dynamodb.send(new GetCommand({TableName:'WizzDispatchJobs_staging',Key:{orderId,SK:'METADATA'},ConsistentRead:true}));
    if(pinnedJob.Item&&Object.prototype.hasOwnProperty.call(pinnedJob.Item,'dispatchCycle')){
      if(process.env.DISPATCH_CYCLE_MODE!=='LEGACY_RESPONSES')return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'PINNED_LEGACY_ACCEPTANCE_REQUIRES_COORDINATED_RELEASE',message:'هذا العرض يحتاج مسار القبول المنسق'})};
      const wave=String(offerId).match(/_W([1-9][0-9]{0,3})$/);if(!wave||Number(wave[1])>1000)return {statusCode:400,headers:corsHeaders,body:JSON.stringify({success:false,code:'INVALID_PINNED_OFFER'})};
      const result=await require('./pinned-legacy-runtime').acceptPinnedLegacyFromDriver({orderId,offerId,waveNumber:Number(wave[1])},accessToken,finalDriverId,request=>createWalletHold(request.driverId,request.amount,request.orderId,request.assignmentAttempt,request.attemptId));
      return {statusCode:result.success?200:result.pending?202:409,headers:corsHeaders,body:JSON.stringify(result)};
    }
    const financialPricing = Object.prototype.hasOwnProperty.call(order,'financialSnapshot') ? require('./financial-order-view').financialOrderPricing(order) : null;
    const normalizedPricing = financialPricing || normalizeOrderPricingToIqd(order);

    // ✅ استخراج holdAmount من goodsSubtotal (قيمة الطلب فقط - بدون رسوم التوصيل والتِب)
    // holdAmount = قيمة المنتجات فقط (للمنصة)
    // deliveryFee + tip = للسائق (كاش مباشرة)
    const holdAmount = Math.round(normalizedPricing.goodsSubtotal || 0);
    
    console.log('💵 Order Goods Subtotal for Hold:', holdAmount, 'IQD');
    console.log('💵 Delivery Fee (for driver):', normalizedPricing.deliveryFee, 'IQD');
    console.log('💵 Tip (for driver):', normalizedPricing.tip, 'IQD');
    console.log('💵 Total shown to driver:', normalizedPricing.total, 'IQD');
    console.log('📊 Order pricing structure:', order.pricing);
    
    // ✅ نثبت: هل الطلب ثابت؟ Hold التحقق الثنائي
    if (order.holdId && order.holdStatus === 'ACTIVE') {
      if(order.driverId===finalDriverId&&['accepted','heading_to_store','arrived_at_store','picked_up','heading_to_customer','arrived_at_customer'].includes(order.status))return {statusCode:200,headers:corsHeaders,body:JSON.stringify({success:true,message:'تم قبول الطلب مسبقًا',data:{orderId,driverId:finalDriverId,holdId:order.holdId,holdStatus:order.holdStatus,holdAmount:order.holdAmount}})};
      console.error('❌ Order already has active holdId:', order.holdId);
      console.error('   holdStatus:', order.holdStatus);
      console.error('   holdAmount:', order.holdAmount);
      return {
        statusCode: 409,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'تم قبول الطلب من سائق آخر',
          error: 'HOLD_ALREADY_EXISTS',
          details: 'لديك حجز نشط. يرجى البحث عن طلبات أخرى'
        })
      };
    }
    
    // ===== 💰 STEP 2: Create Hold on driver wallet =====
    let holdInfo = null;
    try {
      console.log('🔒 Creating Hold on driver wallet...');
      // ✅ FIXED: Use assignmentAttemptCounter instead of waveNumber
      // assignmentAttemptCounter increments on EACH assignment (even if reassigned in Wave 1 again)
      // This ensures unique idempotency keys even when unassign/reassign happens
      const assignmentAttempt = order.assignmentAttemptCounter || 1;
      console.log('📊 Assignment attempt (from assignmentAttemptCounter):', assignmentAttempt);
      holdInfo = await createWalletHold(finalDriverId, holdAmount, orderId, assignmentAttempt);
      console.log('✅ Hold created successfully:', holdInfo);
    } catch (holdError) {
      console.error('❌ Hold creation failed:', holdError);
      console.error('❌ Hold error details:', JSON.stringify(holdError, null, 2));
      
      // ✅ Re-check order to see if another driver accepted while we were processing
      // Adding small delay to ensure first driver's update is visible in DynamoDB
      console.log('🔄 Re-checking order status after Hold failure (with retry)...');
      
      // Helper function to check order status
      const checkOrderStatus = async () => {
        const recheckResult = await dynamodb.send(new GetCommand({
          TableName: ORDERS_TABLE,
          Key: {
            PK: `ORDER#${orderId}`,
            SK: 'META'
          }
        }));
        return recheckResult.Item;
      };
      
      try {
        // First check immediately
        let orderItem = await checkOrderStatus();
        
        // If no hold found, wait 100ms and check again (to handle race condition)
        if (!orderItem?.holdId || orderItem?.holdStatus !== 'ACTIVE') {
          console.log('⏳ First re-check: no hold found, waiting 100ms and checking again...');
          await new Promise(resolve => setTimeout(resolve, 100));
          orderItem = await checkOrderStatus();
        }
        
        // If still no hold found, wait another 100ms and check one more time
        if (!orderItem?.holdId || orderItem?.holdStatus !== 'ACTIVE') {
          console.log('⏳ Second re-check: no hold found, waiting 100ms and checking again...');
          await new Promise(resolve => setTimeout(resolve, 100));
          orderItem = await checkOrderStatus();
        }
        
        if (orderItem?.holdId && orderItem?.holdStatus === 'ACTIVE') {
          console.log('✅ Confirmed: Another driver has accepted this order');
          console.log('   - holdId:', orderItem.holdId);
          console.log('   - driverId:', orderItem.driverId);
          return {
            statusCode: 409,
            headers: corsHeaders,
            body: JSON.stringify({
              success: false,
              message: 'تم قبول الطلب من سائق آخر',
              error: 'ORDER_ALREADY_ACCEPTED',
              details: 'لقد قام سائق آخر بقبول هذا الطلب بالفعل'
            })
          };
        } else {
          console.log('⚠️ Re-check completed: No hold found after 3 attempts');
        }
      } catch (recheckError) {
        console.error('⚠️ Failed to recheck order:', recheckError);
      }
      
      // ✅ Check if error is due to duplicate idempotency (order already assigned to another driver)
      const errorMessage = (holdError.message || '').toLowerCase();
      const errorString = JSON.stringify(holdError).toLowerCase();
      
      const isIdempotencyError = 
        errorMessage.includes('idempotency') || 
        errorMessage.includes('already exists') ||
        errorMessage.includes('already created') ||
        errorMessage.includes('duplicate') ||
        errorMessage.includes('conflict') ||
        errorString.includes('idempotency') ||
        errorString.includes('409') ||
        errorString.includes('conflict');
      
      console.log('🔍 Is idempotency error?', isIdempotencyError);
      
      if (isIdempotencyError) {
        console.log('✅ Detected idempotency conflict - returning user-friendly message');
        return {
          statusCode: 409,
          headers: corsHeaders,
          body: JSON.stringify({
            success: false,
            message: 'تم قبول الطلب من سائق آخر',
            error: 'ORDER_ALREADY_ACCEPTED',
            details: 'لقد قام سائق آخر بقبول هذا الطلب بالفعل'
          })
        };
      }
      
      // Other wallet errors (insufficient balance, etc.)
      console.log('💰 Wallet error (not idempotency related)');

      const holdErrMsg = String(holdError?.message || '');
      const isWalletUnauthorized = holdErrMsg.toLowerCase().includes('unauthorized') && holdErrMsg.toLowerCase().includes('wallet service');

      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'فشل حجز المبلغ على المحفظة',
          error: holdError.message,
          details: isWalletUnauthorized
            ? 'فشل التفويض بين Drivers API وWallet Service. تحقق من WALLET_SERVICE_URL وSERVICE_* في بيئة staging.'
            : 'الرصيد غير كافٍ أو حدث خطأ في المحفظة'
        })
      };
    }
    
    // ===== 🌊 STEP 3: Call WaveSystem_HandleDriverAccept Lambda =====
    const waveSystemAcceptFn = (process.env.WAVESYSTEM_HANDLE_DRIVER_ACCEPT_FUNCTION_NAME || '').trim();
    if (!waveSystemAcceptFn) {
      console.warn('⚠️ WaveSystem accept handler is not configured. Skipping WaveSystem invocation.');
      return {
        statusCode: 503,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'WaveSystem غير مُفعّل حالياً في هذا البيئة',
          error: 'WAVESYSTEM_NOT_CONFIGURED'
        })
      };
    }

    console.log(`📞 Calling ${waveSystemAcceptFn}...`);
    const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
    const lambda = new LambdaClient({ region: 'us-east-1' });
    
    const payload = {
      body: JSON.stringify({
        offerId,
        driverId: finalDriverId,
        orderId,
        holdId: holdInfo.holdId,
        holdStatus: holdInfo.status,
        holdAmount: holdInfo.amount
      })
    };
    
    const command = new InvokeCommand({
      FunctionName: waveSystemAcceptFn,
      InvocationType: 'RequestResponse',
      Payload: JSON.stringify(payload)
    });
    
    const response = await lambda.send(command);
    const rawPayload = Buffer.from(response.Payload || '').toString();
    let result;
    try {
      result = rawPayload ? JSON.parse(rawPayload) : {};
    } catch (parseError) {
      console.error('❌ Failed to parse WaveSystem Lambda payload as JSON');
      console.error('   - Raw payload:', rawPayload);
      result = {};
    }
    
    console.log('✅ WaveSystem Lambda response:', result);

    // Handle Lambda invocation-level failures (unhandled exception, timeouts, etc.)
    const invocationFailed = Boolean(response.FunctionError) || Boolean(result?.errorMessage) || (!result?.statusCode && !result?.body);
    if (invocationFailed) {
      console.error('❌ WaveSystem invocation failed');
      console.error('   - FunctionError:', response.FunctionError);
      console.error('   - errorMessage:', result?.errorMessage);

      // IMPORTANT: release hold to avoid orphan ACTIVE hold when accept fails
      let holdReleased = false;
      try {
        await releaseWalletHold(holdInfo.holdId, 'WAVE_ACCEPT_FAILED', orderId, finalDriverId);
        holdReleased = true;
      } catch (releaseErr) {
        console.error('⚠️ Failed to release hold after WaveSystem invocation failure:', releaseErr?.message || releaseErr);
      }

      return {
        statusCode: 502,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'فشل في قبول العرض',
          error: 'WAVESYSTEM_INVOCATION_FAILED',
          details: response.FunctionError || result?.errorMessage || 'WaveSystem did not return a valid proxy response',
          data: {
            holdId: holdInfo?.holdId,
            holdStatus: holdInfo?.status,
            holdAmount: holdInfo?.amount,
            holdReleased
          }
        })
      };
    }
    
    // ===== 💾 STEP 4: Update Order with Hold information =====
    try {
      console.log('💾 Updating order with Hold info...');
      console.log('   - Order ID:', orderId);
      console.log('   - Hold ID:', holdInfo.holdId);
      console.log('   - Hold Amount:', holdInfo.amount);
      console.log('   - Hold Status:', holdInfo.status);
      console.log('   - Table:', ORDERS_TABLE);
      
      const updateResult = await dynamodb.send(new UpdateCommand({
        TableName: ORDERS_TABLE,
        Key: {
          PK: `ORDER#${orderId}`,
          SK: 'META'
        },
        UpdateExpression: 'SET holdId = :holdId, holdStatus = :holdStatus, holdAmount = :holdAmount, pricingFrozen = :frozen, walletFinancialStatus = :holdStatus, updatedAt = :now',
        ConditionExpression:'attribute_not_exists(financialSnapshot) AND attribute_not_exists(commercialPricing) AND attribute_not_exists(financialAcceptance) AND attribute_not_exists(financialOutcome) AND attribute_not_exists(codFinancialEvidence) AND driverId = :assignedDriver AND #orderStatus <> :delivered AND #orderStatus <> :completed',
        ExpressionAttributeNames:{'#orderStatus':'status'},
        ExpressionAttributeValues: {
          ':holdId': holdInfo.holdId,
          ':assignedDriver': finalDriverId,
          ':delivered':'delivered',
          ':completed':'completed',
          ':holdStatus': holdInfo.status,
          ':holdAmount': Number(holdInfo.amount),  // ✅ تأكد من تحويله لرقم
          ':frozen': true,
          ':now': new Date().toISOString()
        },
        ReturnValues: 'ALL_NEW'
      }));
      
      console.log('✅ Order updated with Hold info successfully');
      console.log('   - Updated attributes:', JSON.stringify({
        holdId: updateResult.Attributes?.holdId,
        holdAmount: updateResult.Attributes?.holdAmount,
        holdStatus: updateResult.Attributes?.holdStatus
      }));
    } catch (updateError) {
      console.error('❌ CRITICAL: Failed to update order with Hold info');
      console.error('   - Error name:', updateError.name);
      console.error('   - Error message:', updateError.message);
      console.error('   - Error code:', updateError.code);
      console.error('   - Full error:', JSON.stringify(updateError, null, 2));
      // Don't fail the whole operation - Hold is already created
    }
    
    // ===== 📤 STEP 5: Return response (normalized) =====
    let waveResponse = {};
    try {
      waveResponse = typeof result.body === 'string' && result.body ? JSON.parse(result.body) : (result.body || {});
    } catch (parseBodyError) {
      console.error('⚠️ Failed to parse WaveSystem body JSON:', parseBodyError?.message || parseBodyError);
      waveResponse = {};
    }

    const waveStatusCode = Number.isInteger(result.statusCode) ? result.statusCode : (waveResponse?.statusCode || 500);
    const waveSuccess = (typeof waveResponse.success === 'boolean')
      ? waveResponse.success
      : (waveStatusCode >= 200 && waveStatusCode < 300);

    // If WaveSystem says accept failed (or returned non-2xx), release the hold.
    if (!waveSuccess || waveStatusCode >= 400) {
      let holdReleased = false;
      try {
        await releaseWalletHold(holdInfo.holdId, 'WAVE_ACCEPT_FAILED', orderId, finalDriverId);
        holdReleased = true;
      } catch (releaseErr) {
        console.error('⚠️ Failed to release hold after WaveSystem non-success response:', releaseErr?.message || releaseErr);
      }

      return {
        statusCode: waveStatusCode >= 400 ? waveStatusCode : 500,
        headers: corsHeaders,
        body: JSON.stringify({
          ...waveResponse,
          success: false,
          message: waveResponse.message || 'فشل في قبول العرض',
          data: {
            ...(waveResponse.data || {}),
            holdId: holdInfo.holdId,
            holdStatus: holdInfo.status,
            holdAmount: holdInfo.amount,
            holdReleased
          }
        })
      };
    }

    return {
      statusCode: waveStatusCode,
      headers: corsHeaders,
      body: JSON.stringify({
        ...waveResponse,
        success: true,
        message: waveResponse.message || 'تم قبول العرض بنجاح',
        data: {
          ...(waveResponse.data || {}),
          holdId: holdInfo.holdId,
          holdStatus: holdInfo.status,
          holdAmount: holdInfo.amount
        }
      })
    };
    
  } catch (error) {
    console.error('❌ Error accepting wave offer:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        success: false,
        message: 'خطأ في قبول الطلب',
        error: error.message
      })
    };
  }
}

/**
 * 🚫 Reject Wave Offer
 * Proxy request to WaveSystem_HandleDriverReject Lambda
 */
async function rejectWaveOffer(driverId, body, corsHeaders, accessToken) {
  console.log('🚫 Reject Wave Offer called');
  console.log('Driver ID from token:', driverId);
  console.log('Request body:', JSON.stringify(body, null, 2));
  
  try {
    const { offerId, orderId, driverId: driverIdFromBody } = body;
    
    // Use driverId from body if token extraction failed
    const finalDriverId = driverId;
    
    console.log('Final Driver ID:', finalDriverId);
    
    if (!offerId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'Missing required field: offerId'
        })
      };
    }
    
    if (!finalDriverId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'Missing required field: driverId'
        })
      };
    }
    
    // Call WaveSystem_HandleDriverReject Lambda
    const waveSystemRejectFn = (process.env.WAVESYSTEM_HANDLE_DRIVER_REJECT_FUNCTION_NAME || '').trim();
    if (!waveSystemRejectFn) {
      console.warn('⚠️ WaveSystem reject handler is not configured. Skipping WaveSystem invocation.');
      return {
        statusCode: 503,
        headers: corsHeaders,
        body: JSON.stringify({
          success: false,
          message: 'WaveSystem غير مُفعّل حالياً في هذا البيئة',
          error: 'WAVESYSTEM_NOT_CONFIGURED'
        })
      };
    }

    const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
    const lambda = new LambdaClient({ region: 'us-east-1' });
    
    const payload = {
      ...(typeof accessToken === 'string' && accessToken ? {headers:{Authorization:'Bearer '+accessToken}} : {}),
      body: JSON.stringify({
        offerId,
        driverId: finalDriverId,
        orderId
      })
    };
    
    const command = new InvokeCommand({
      FunctionName: waveSystemRejectFn,
      InvocationType: 'RequestResponse',
      Payload: JSON.stringify(payload)
    });
    
    const response = await lambda.send(command);
    const result = JSON.parse(Buffer.from(response.Payload).toString());
    
    console.log('✅ Lambda response:', result);
    
    // Return the Lambda's response
    return {
      statusCode: result.statusCode || 200,
      headers: corsHeaders,
      body: result.body
    };
    
  } catch (error) {
    console.error('❌ Error rejecting wave offer:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        success: false,
        message: 'خطأ في رفض الطلب',
        error: error.message
      })
    };
  }
}

/**
 * 📊 Get driver performance metrics
 * GET /driver/metrics
 * Returns acceptance rate, response rate, and other statistics
 */
async function getDriverMetrics(driverId, corsHeaders) {
  try {
    if(process.env.DRIVER_PERFORMANCE_SNAPSHOT_READS_ENABLED==='true'){const p=await require('./driver-performance-snapshot').readSnapshot({db:dynamodb,GetCommand,driverId,includeDetails:false});return {statusCode:200,headers:{...corsHeaders,'Cache-Control':'no-store'},body:JSON.stringify({...p,totalAccepted:p.acceptance?.accepted??0,totalRejected:p.acceptance?.declined??0,totalExpired:p.acceptance?.expiredDelivered??0,responseRate:p.acceptance?.sampleSize?(p.acceptance.accepted+p.acceptance.declined)/p.acceptance.sampleSize:null,totalOffersReceived:p.acceptance?.sampleSize??0,consecutiveRejections:p.rejections?.consecutive??null,rating:p.customerRating,totalTrips:p.completion?p.completion.completed+p.completion.returned:null})};}
    console.log(`📊 Fetching metrics for driver: ${driverId}`);
    
    // جلب metrics من WizzDriverPerformanceMetrics
    const result = await dynamodb.send(new GetCommand({
      TableName: DRIVER_PERFORMANCE_METRICS_TABLE,
      Key: {
        PK: `DRIVER#${driverId}`,
        SK: 'METRICS'
      }
    }));
    
    if (!result.Item) {
      console.log('⚠️ No metrics found for driver, returning defaults');
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: JSON.stringify({
          acceptanceRate: 0,
          responseRate: 0,
          completionRate: 0,
          totalAccepted: 0,
          totalRejected: 0,
          totalExpired: 0,
          totalOffersReceived: 0,
          consecutiveRejections: 0,
          rating: 0,
          totalTrips: 0
        })
      };
    }
    
    const metrics = result.Item;
    
    // إرجاع البيانات
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({
        acceptanceRate: metrics.acceptanceRate || 0,
        responseRate: metrics.responseRate || 0,
        completionRate: metrics.completionRateStatus && metrics.completionRateStatus !== 'AVAILABLE' ? null : (metrics.completionRate || 0),
      completionRateStatus: metrics.completionRateStatus || null,
        totalAccepted: metrics.totalAccepted || 0,
        totalRejected: metrics.totalRejected || 0,
        totalExpired: metrics.totalExpired || 0,
        totalOffersReceived: metrics.totalOffersReceived || 0,
        consecutiveRejections: metrics.consecutiveRejections || 0,
        rating: metrics.rating || 0,
        totalTrips: metrics.totalTrips || 0,
        updatedAt: metrics.updatedAt || null
      })
    };
    
  } catch (error) {
    console.error('❌ Error fetching driver metrics:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'خطأ في جلب إحصائيات السائق',
        message: error.message
      })
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 🚗 ACTIVE ORDER MANAGEMENT APIs
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Get order details by ID
 * GET /driver/orders/:orderId
 */
async function getOrderById(driverId, orderId, corsHeaders) {
  try {
    console.log(`📦 Fetching order ${orderId} for driver ${driverId}`);
    
    // Get order from Orders table using PK/SK structure
    const result = await dynamodb.send(new GetCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      }
    }));
    
    if (!result.Item) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Order not found',
          message: 'الطلب غير موجود'
        })
      };
    }
    
    const order = result.Item;
    
    // Verify driver is assigned to this order
    if (order.driverId !== driverId) {
      return {
        statusCode: 403,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Forbidden',
          message: 'هذا الطلب غير مخصص لك'
        })
      };
    }
    
    // Format response to match ActiveOrder model
    const financialPricing = Object.prototype.hasOwnProperty.call(order,'financialSnapshot') ? require('./financial-order-view').financialOrderPricing(order) : null;
    const normalizedPricing = financialPricing || normalizeOrderPricingToIqd(order);

    const response = {
      orderId: order.orderId,
      status: order.status || 'accepted',
      
      // Pickup data supports current store fields and legacy order aliases.
      ...require('./driver-trip-route').pickupView(order),
      restaurantLat: order.restaurantLat || order.pickupLatitude,
      restaurantLng: order.restaurantLng || order.pickupLongitude,
      
      // Customer info
      customerId: order.customerId || order.userId,
      customerName: order.customerName || order.deliveryName,
      deliveryAddress: order.deliveryAddress || order.customerAddress, // Full address object
      customerAddress: order.customerAddress || order.deliveryAddress, // Keep for backward compatibility
      customerLat: order.customerLat || order.deliveryLatitude || (order.deliveryAddress && order.deliveryAddress.lat),
      customerLng: order.customerLng || order.deliveryLongitude || (order.deliveryAddress && order.deliveryAddress.lng),
      customerPhone: order.customerPhone || order.userPhone,
      customerLandmark: order.customerLandmark || order.deliveryLandmark || (order.deliveryAddress && order.deliveryAddress.landmark),
      
      // Order details
      orderNumber: order.orderNumber,
      total: normalizedPricing.total,
      totalAmount: normalizedPricing.total,
      paymentMethod: order.paymentMethod || 'cash',
      items: order.items || [],
      deliveryInstructions: order.deliveryInstructions,
      
      ...(financialPricing ? {financialAssignment:{offerId:order.financialAcceptance.offerId,attempt:order.assignmentAttemptCounter,...(order.exceptionPolicy?{exceptionPolicyVersion:order.exceptionPolicy.version}:{}),returnId:order.returnCaseId||null,returnStatus:order.returnStatus||null,serverNow:new Date().toISOString(),returnHandover:order.returnHandover||null,returnInstructions:order.returnInstructions||null},driverEarnings:financialPricing.driverEarnings,holdId:order.holdId,holdStatus:order.holdStatus,holdAmount:financialPricing.holdRequiredAmount} : {}),
      // Pricing breakdown (NEW - for frontend display)
      pricing: {
        ...(financialPricing || {}),
        goodsSubtotal: normalizedPricing.goodsSubtotal,
        deliveryFee: normalizedPricing.deliveryFee,
        tip: normalizedPricing.tip,
        total: normalizedPricing.total,
      },
      
      // Timestamps
      acceptedAt: order.acceptedAt,
      arrivedAtStoreAt: order.arrivedAtStoreAt,
      pickedUpAt: order.pickedUpAt,
      arrivedAtCustomerAt: order.arrivedAtCustomerAt,
      deliveredAt: order.deliveredAt,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt
    };
    
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify(response)
    };
    
  } catch (error) {
    console.error('❌ Error fetching order:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to fetch order',
        message: 'فشل في جلب بيانات الطلب'
      })
    };
  }
}

/**
 * Get driver's current active order
 * GET /driver/active-order
 */
async function getActiveOrder(driverId, corsHeaders) {
  try {
    console.log(`🔍 Checking active order for driver ${driverId}`);
    
    // Check driver's live state for current order
    const liveStateResult = await dynamodb.send(new GetCommand({
      TableName: DRIVER_LIVE_STATE_TABLE,
      Key: { driverId }
    }));
    
    console.log(`📊 Driver live state:`, JSON.stringify(liveStateResult.Item, null, 2));
    
    if (!liveStateResult.Item || !liveStateResult.Item.currentOrderId) {
      console.log(`ℹ️ No active order found for driver ${driverId}`);
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: JSON.stringify({
          hasActiveOrder: false,
          order: null
        })
      };
    }
    
    const currentOrderId = liveStateResult.Item.currentOrderId;
    console.log(`✅ Driver has active order: ${currentOrderId}`);
    
    // Fetch order details
    const orderResponse = await getOrderById(driverId, currentOrderId, corsHeaders);
    
    // A failed read must remain an error; it does not mean the assignment vanished.
    if (orderResponse.statusCode !== 200) {
      return orderResponse;
    }

    // Parse order data
    const orderData = JSON.parse(orderResponse.body);
    
    console.log(`✅ Active order fetched successfully: ${currentOrderId}, status: ${orderData.status}`);
    
    // Return in expected format with hasActiveOrder flag
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({
        hasActiveOrder: true,
        order: orderData
      })
    };
    
  } catch (error) {
    console.error('❌ Error fetching active order:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to fetch active order',
        message: 'فشل في جلب الطلب النشط'
      })
    };
  }
}

/**
 * 🆕 Unassign driver from active order (order stays active, gets reassigned)
 * POST /driver/active-order/unassign
 * Body: { reason: string }
 * 
 * الفرق عن cancel-by-driver:
 * - unassign: الطلب يبقى نشط، يتم البحث عن سائق بديل (reassigning)
 * - cancel: الطلب يُلغى نهائياً للجميع (canceled_by_driver)
 */
async function unassignActiveOrder(driverId, body, corsHeaders) {
  console.log(`\n\n🚨 UNASSIGN FUNCTION CALLED! driverId=${driverId}, body=`, JSON.stringify(body));
  try {
    console.log(`🔄 Driver ${driverId} requesting unassignment:`, body);
    
    const now = new Date().toISOString();
    const { reason } = body;
    
    if (!reason) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Missing reason',
          message: 'يجب تحديد سبب فك الارتباط'
        })
      };
    }
    
    // ===== STEP 1: Get driver's active order =====
    const liveStateResult = await dynamodb.send(new GetCommand({
      TableName: DRIVER_LIVE_STATE_TABLE,
      Key: { driverId }
    }));
    
    if (!liveStateResult.Item || !liveStateResult.Item.currentOrderId) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'No active order',
          message: 'لا يوجد طلب نشط حالياً'
        })
      };
    }
    
    const orderId = liveStateResult.Item.currentOrderId;
    console.log(`📋 Found active order: ${orderId}`);
    
    // ===== STEP 2: Get order to verify status =====
    const orderResult = await dynamodb.send(new GetCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      }
    }));
    
    if (!orderResult.Item) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Order not found',
          message: 'الطلب غير موجود'
        })
      };
    }
    
    const order = orderResult.Item;
    
    if(!order.driverId&&order.status==='reassigning'&&(order.driverHistory||[]).some(row=>row.driverId===driverId)){await cleanupFinishedOrder(dynamodb,DRIVER_LIVE_STATE_TABLE,driverId,orderId);return {statusCode:200,headers:corsHeaders,body:JSON.stringify({success:true,orderId,message:'تم فك ارتباط السائق مسبقًا',holdReleased:order.holdStatus==='RELEASED'})};}
    // Verify this order belongs to the driver
    if (order.driverId !== driverId) {
      return {
        statusCode: 403,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Forbidden',
          message: 'هذا الطلب غير مخصص لك'
        })
      };
    }
    
    // Verify order can be unassigned (only before pickup)
    const allowedStatuses = ['accepted', 'heading_to_store', 'arrived_at_store'];
    if (!allowedStatuses.includes(order.status)) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Cannot unassign',
          message: order.status === 'picked_up' || order.status === 'heading_to_customer' || order.status === 'arrived_at_customer'
            ? 'لا يمكن فك الارتباط بعد استلام الطلب من المطعم. يجب إلغاء الطلب بدلاً من ذلك.'
            : `لا يمكن فك الارتباط في حالة ${order.status}`
        })
      };
    }
    
    // ===== STEP 3: Call Order Service (handles Hold release + DB update + WebSocket) =====
    try {
      let orderServiceResult;
      try{orderServiceResult=await callOrderServiceUnassign(orderId,driverId,reason,driverId);}catch(error){
        const {Item:latest}=await dynamodb.send(new GetCommand({TableName:ORDERS_TABLE,Key:{PK:`ORDER#${orderId}`,SK:'META'},ConsistentRead:true}));
        if(!latest||latest.driverId||latest.status!=='reassigning'||!(latest.driverHistory||[]).some(row=>row.driverId===driverId))throw error;
        orderServiceResult={success:true,newStatus:'reassigning',holdReleased:latest.holdStatus==='RELEASED'};
      }
      
      console.log('✅ Order Service Unassign completed:', orderServiceResult);
      
      // ===== STEP 4: Update WizzDriverLiveState - Make driver available again =====
      console.log(`📊 Updating WizzDriverLiveState for driver ${driverId}`);
      await cleanupFinishedOrder(dynamodb,DRIVER_LIVE_STATE_TABLE,driverId,orderId);
      console.log('✅ Driver live state updated - Driver is now available for new orders');
      
      // ===== STEP 5: Update driver metrics (unassignment tracking) =====
      try {
        await dynamodb.send(new UpdateCommand({
          TableName: DRIVER_PERFORMANCE_METRICS_TABLE,
          Key: {
            PK: `DRIVER#${driverId}`,
            SK: 'METRICS'
          },
          UpdateExpression: 'ADD totalUnassigned :one SET unassignmentRate = if_not_exists(unassignmentRate, :zero) + :increment, updatedAt = :updatedAt',
          ExpressionAttributeValues: {
            ':one': 1,
            ':zero': 0,
            ':increment': 0.01,
            ':updatedAt': now
          }
        }));
      } catch (metricsError) {
        console.warn('⚠️ Failed to update metrics:', metricsError);
      }
      
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: JSON.stringify({
          success: true,
          message: orderServiceResult.holdReleased 
            ? 'تم فك ارتباطك من الطلب وإعادة المبلغ المحجوز. يتم البحث عن سائق بديل.' 
            : 'تم فك ارتباطك من الطلب. يتم البحث عن سائق بديل.',
          orderId,
          unassignedAt: now,
          holdReleased: orderServiceResult.holdReleased,
          newStatus: orderServiceResult.newStatus
        })
      };
      
    } catch (orderServiceError) {
      console.error('❌ Order Service Unassign failed:', orderServiceError);
      
      // Return error to driver
      return {
        statusCode: 500,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Order Service Unassign failed',
          message: 'فشل في فك الارتباط، يرجى المحاولة مرة أخرى',
          details: orderServiceError.message
        })
      };
    }
    
  } catch (error) {
    console.error('❌ Error unassigning from order:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to unassign from order',
        message: 'فشل في فك الارتباط من الطلب'
      })
    };
  }
}

/**
 * Update order status to heading to store (driver started journey)
 * POST /driver/orders/:orderId/start-heading
 */
async function startHeadingToStore(driverId, orderId, corsHeaders) {
  try {
    const financeFence=require('./legacy-order-policy').driverProgressFence('heading_to_store');
    console.log(`🚗 Driver ${driverId} started heading to store for order ${orderId}`);
    
    const now = new Date().toISOString();
    
    // Update order status
    await dynamodb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: 'SET #status = :status, orderStatus = :status, startHeadingToStoreAt = :startedAt, updatedAt = :updatedAt, updatedBy = :updatedBy',
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: {
        ':status': 'heading_to_store',
        ':startedAt': now,
        ':updatedAt': now,
        ':updatedBy': 'driver_app',
        ':driverId': driverId,
        ...financeFence.values
      },
      ConditionExpression: 'driverId = :driverId AND ('+financeFence.condition+')'
    }));
    
    console.log(`✅ Order ${orderId} status updated to heading_to_store`);
    
    // Get updated order
    return await getOrderById(driverId, orderId, corsHeaders);
    
  } catch (error) {
    console.error('❌ Error updating start heading to store:', error);
    return {
      statusCode: error.name==='ConditionalCheckFailedException'?409:500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to update status',
        message: 'فشل في تحديث حالة بدء التوجه للمطعم'
      })
    };
  }
}

/**
 * Update order status to arrived at store
 * POST /driver/orders/:orderId/arrive-store
 */
async function arriveAtStore(driverId, orderId, corsHeaders) {
  try {
    const financeFence=require('./legacy-order-policy').driverProgressFence('arrived_at_store');
    console.log(`🏪 Driver ${driverId} arrived at store for order ${orderId}`);
    
    const now = new Date().toISOString();
    
    // 🚗 Get driver info to add to order
    const driverInfo = await getDriverInfo(driverId);
    
    // Update order status with driver info
    const updateExpression = driverInfo 
      ? 'SET #status = :status, orderStatus = :status, arrivedAtStoreAt = :arrivedAt, updatedAt = :updatedAt, driverName = :driverName, driverPhone = :driverPhone, vehicleType = :vehicleType, vehiclePlate = :vehiclePlate'
      : 'SET #status = :status, orderStatus = :status, arrivedAtStoreAt = :arrivedAt, updatedAt = :updatedAt';
    
    const expressionValues = {
      ':status': 'arrived_at_store',
      ':arrivedAt': now,
      ':updatedAt': now,
      ':driverId': driverId,
        ...financeFence.values
    };
    
    if (driverInfo) {
      Object.assign(expressionValues, {
        ':driverName': driverInfo.driverName,
        ':driverPhone': driverInfo.driverPhone,
        ':vehicleType': driverInfo.vehicleType,
        ':vehiclePlate': driverInfo.vehiclePlate
      });
    }
    
    await dynamodb.send(new UpdateCommand(await require('./driver-performance-progress').bindPerformanceProgress({db:dynamodb,GetCommand,driverId,orderId,eventField:'arrivedAtStoreAt',operation:{
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: expressionValues,
      ConditionExpression: 'driverId = :driverId AND ('+financeFence.condition+')'
    }})));
    
    // Get updated order
    return await getOrderById(driverId, orderId, corsHeaders);
    
  } catch (error) {
    console.error('❌ Error updating arrived at store:', error);
    return {
      statusCode: error.name==='ConditionalCheckFailedException'?409:500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to update status',
        message: 'فشل في تحديث حالة الوصول للمطعم'
      })
    };
  }
}

/**
 * Update order status to picked up
 * POST /driver/orders/:orderId/pickup
 */
async function pickupOrder(driverId, orderId, corsHeaders) {
  try {
    const financeFence=require('./legacy-order-policy').driverProgressFence('picked_up');
    console.log(`📦 Driver ${driverId} picked up order ${orderId}`);
    
    const now = new Date().toISOString();
    
    // 🚗 Get driver info to add to order
    const driverInfo = await getDriverInfo(driverId);
    
    // Update order status with driver info
    const updateExpression = driverInfo 
      ? 'SET #status = :status, orderStatus = :status, pickedUpAt = :pickedUpAt, updatedAt = :updatedAt, driverName = :driverName, driverPhone = :driverPhone, vehicleType = :vehicleType, vehiclePlate = :vehiclePlate'
      : 'SET #status = :status, orderStatus = :status, pickedUpAt = :pickedUpAt, updatedAt = :updatedAt';
    
    const expressionValues = {
      ':status': 'picked_up',
      ':pickedUpAt': now,
      ':updatedAt': now,
      ':driverId': driverId,
        ...financeFence.values
    };
    
    if (driverInfo) {
      Object.assign(expressionValues, {
        ':driverName': driverInfo.driverName,
        ':driverPhone': driverInfo.driverPhone,
        ':vehicleType': driverInfo.vehicleType,
        ':vehiclePlate': driverInfo.vehiclePlate
      });
    }
    
    await dynamodb.send(new UpdateCommand(await require('./driver-performance-progress').bindPerformanceProgress({db:dynamodb,GetCommand,driverId,orderId,eventField:'pickedUpAt',operation:{
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: expressionValues,
      ConditionExpression: 'driverId = :driverId AND ('+financeFence.condition+')'
    }})));
    
    // Get updated order
    return await getOrderById(driverId, orderId, corsHeaders);
    
  } catch (error) {
    console.error('❌ Error updating pickup:', error);
    return {
      statusCode: error.name==='ConditionalCheckFailedException'?409:500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to update pickup status',
        message: 'فشل في تحديث حالة استلام الطلب'
      })
    };
  }
}

/**
 * Update order status to heading to customer (after pickup)
 * POST /driver/orders/:orderId/start-heading-to-customer
 */
async function startHeadingToCustomer(driverId, orderId, corsHeaders) {
  try {
    const financeFence=require('./legacy-order-policy').driverProgressFence('heading_to_customer');
    console.log(`🚗 Driver ${driverId} started heading to customer for order ${orderId}`);
    
    const now = new Date().toISOString();
    
    // 🚗 Get driver info to add to order
    const driverInfo = await getDriverInfo(driverId);
    
    // Update order status with driver info
    const updateExpression = driverInfo 
      ? 'SET #status = :status, orderStatus = :status, startHeadingToCustomerAt = :startedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, driverName = :driverName, driverPhone = :driverPhone, vehicleType = :vehicleType, vehiclePlate = :vehiclePlate'
      : 'SET #status = :status, orderStatus = :status, startHeadingToCustomerAt = :startedAt, updatedAt = :updatedAt, updatedBy = :updatedBy';
    
    const expressionValues = {
      ':status': 'heading_to_customer',
      ':startedAt': now,
      ':updatedAt': now,
      ':updatedBy': 'driver_app',
      ':driverId': driverId,
        ...financeFence.values
    };
    
    if (driverInfo) {
      Object.assign(expressionValues, {
        ':driverName': driverInfo.driverName,
        ':driverPhone': driverInfo.driverPhone,
        ':vehicleType': driverInfo.vehicleType,
        ':vehiclePlate': driverInfo.vehiclePlate
      });
    }
    
    await dynamodb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: expressionValues,
      ConditionExpression: 'driverId = :driverId AND ('+financeFence.condition+')'
    }));
    
    console.log(`✅ Order ${orderId} status updated to heading_to_customer`);
    
    // Get updated order
    return await getOrderById(driverId, orderId, corsHeaders);
    
  } catch (error) {
    console.error('❌ Error updating start heading to customer:', error);
    return {
      statusCode: error.name==='ConditionalCheckFailedException'?409:500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to update status',
        message: 'فشل في تحديث حالة بدء التوجه للعميل'
      })
    };
  }
}

/**
 * Update order status to arrived at customer
 * POST /driver/orders/:orderId/arrive-customer
 */
async function arriveAtCustomer(driverId, orderId, corsHeaders) {
  try {
    const financeFence=require('./legacy-order-policy').driverProgressFence('arrived_at_customer');
    console.log(`🏠 Driver ${driverId} arrived at customer for order ${orderId}`);
    
    const now = new Date().toISOString();
    
    // 🚗 Get driver info to add to order
    const driverInfo = await getDriverInfo(driverId);
    
    // Update order status with driver info
    const updateExpression = driverInfo 
      ? 'SET #status = :status, orderStatus = :status, arrivedAtCustomerAt = :arrivedAt, updatedAt = :updatedAt, driverName = :driverName, driverPhone = :driverPhone, vehicleType = :vehicleType, vehiclePlate = :vehiclePlate'
      : 'SET #status = :status, orderStatus = :status, arrivedAtCustomerAt = :arrivedAt, updatedAt = :updatedAt';
    
    const expressionValues = {
      ':status': 'arrived_at_customer',
      ':arrivedAt': now,
      ':updatedAt': now,
      ':driverId': driverId,
        ...financeFence.values
    };
    
    if (driverInfo) {
      Object.assign(expressionValues, {
        ':driverName': driverInfo.driverName,
        ':driverPhone': driverInfo.driverPhone,
        ':vehicleType': driverInfo.vehicleType,
        ':vehiclePlate': driverInfo.vehiclePlate
      });
    }
    
    await dynamodb.send(new UpdateCommand(await require('./driver-performance-progress').bindPerformanceProgress({db:dynamodb,GetCommand,driverId,orderId,eventField:'arrivedAtCustomerAt',operation:{
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: expressionValues,
      ConditionExpression: 'driverId = :driverId AND ('+financeFence.condition+')'
    }})));
    
    // Get updated order
    return await getOrderById(driverId, orderId, corsHeaders);
    
  } catch (error) {
    console.error('❌ Error updating arrived at customer:', error);
    return {
      statusCode: error.name==='ConditionalCheckFailedException'?409:500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to update status',
        message: 'فشل في تحديث حالة الوصول للعميل'
      })
    };
  }
}

/**
 * Complete order delivery
 * POST /driver/orders/:orderId/deliver
 * Body: { cashCollected?: number, deliveryNotes?: string }
 */
async function deliverOrder(driverId, orderId, body, corsHeaders, accessToken) {
  try {
    console.log(`✅ Driver ${driverId} delivering order ${orderId}`, body);
    
    const now = new Date().toISOString();
    
    // 🚗 Get driver info to add to order
    const driverInfo = await getDriverInfo(driverId);
    
    // 🔍 GET ORDER FIRST to check holdId and holdAmount
    const getOrderResult = await dynamodb.send(new GetCommand({
      TableName: ORDERS_TABLE,
      ConsistentRead: true,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      }
    }));
    
    const order = getOrderResult.Item;
    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }
    
    if (order.driverId !== driverId) return {statusCode:403,headers:corsHeaders,body:JSON.stringify({success:false,message:'الطلب غير مسند لهذا السائق'})};
    if (['financialSnapshot','commercialPricing','financialAcceptance','financialOutcome','codFinancialEvidence'].some(k=>Object.prototype.hasOwnProperty.call(order,k))) {
      try {
        const pricing=require('./financial-order-view').financialOrderPricing(order);
        if(body.cashAmount!==undefined&&body.cashAmount!==pricing.total)throw Error('COD_CASH_CONFIRMATION_MISMATCH');
        const {invokeFinancialCompletion}=require('./financial-accept-client');
        const result=await invokeFinancialCompletion({orderId,driverId,cashCollected:body.cashCollected===true},accessToken);
        return {statusCode:200,headers:corsHeaders,body:JSON.stringify(result)};
      } catch {return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'COD_COMPLETION_UNAVAILABLE',message:'تعذر تأكيد التسليم والتسوية؛ حدّث الطلب قبل إعادة المحاولة'})};}
    }

    if (['delivered','completed'].includes(order.status)) {await cleanupFinishedOrder(dynamodb,DRIVER_LIVE_STATE_TABLE,driverId,orderId);return {statusCode:200,headers:corsHeaders,body:JSON.stringify({success:true,message:'تم تسجيل التوصيل مسبقًا',data:{orderId,holdCaptured:order.holdStatus==='CAPTURED'}})};}
    if (!['picked_up','heading_to_customer','arrived_at_customer'].includes(order.status)) return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,message:'حالة الطلب لا تسمح بإكمال التوصيل'})};
    let captureResult=null;
    // ✅ Get cashCollected checkbox value from request body
    const cashCollected = body.cashCollected === true; // boolean
    const cashCollectedAmount = body.cashAmount || body.cashCollected || null; // المبلغ الفعلي
    
    console.log(`💵 Cash Collection Info:`);
    console.log(`   - Checkbox Confirmed: ${cashCollected}`);
    console.log(`   - Cash Amount: ${cashCollectedAmount} IQD`);
    
    // Update order status with driver info AND hold status AND cashCollected
    const updateExpression = driverInfo 
      ? 'SET #status = :status, deliveredAt = :deliveredAt, cashCollected = :cashCollected, cashCollectedAmount = :cashAmount, deliveryNotes = :deliveryNotes, holdStatus = :holdStatus, walletFinancialStatus = :financialStatus, updatedAt = :updatedAt, driverName = :driverName, driverPhone = :driverPhone, vehicleType = :vehicleType, vehiclePlate = :vehiclePlate'
      : 'SET #status = :status, deliveredAt = :deliveredAt, cashCollected = :cashCollected, cashCollectedAmount = :cashAmount, deliveryNotes = :deliveryNotes, holdStatus = :holdStatus, walletFinancialStatus = :financialStatus, updatedAt = :updatedAt';
    
    const expressionValues = {
      ':status': 'delivered',
      ':deliveredAt': now,
      ':cashCollected': cashCollected, // ← من checkbox
      ':cashAmount': cashCollectedAmount, // ← المبلغ الفعلي المستلم
      ':deliveryNotes': body.deliveryNotes || null,
      ':holdStatus': order.holdStatus || 'NONE',
      ':financialStatus': order.holdId && order.holdStatus==='ACTIVE'?'PENDING_CAPTURE':(order.holdStatus||'NONE'),
      ':originalStatus': order.status,
      ':updatedAt': now,
      ':driverId': driverId
    };
    
    if (driverInfo) {
      Object.assign(expressionValues, {
        ':driverName': driverInfo.driverName,
        ':driverPhone': driverInfo.driverPhone,
        ':vehicleType': driverInfo.vehicleType,
        ':vehiclePlate': driverInfo.vehiclePlate
      });
    }
    
    await dynamodb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        '#status': 'status'
      },
      ExpressionAttributeValues: expressionValues,
      ConditionExpression: 'attribute_not_exists(financialSnapshot) AND attribute_not_exists(commercialPricing) AND attribute_not_exists(financialAcceptance) AND attribute_not_exists(financialOutcome) AND attribute_not_exists(codFinancialEvidence) AND driverId = :driverId AND #status = :originalStatus'
    }));
    await cleanupFinishedOrder(dynamodb,DRIVER_LIVE_STATE_TABLE,driverId,orderId);
    // 💰 CAPTURE HOLD if exists and is ACTIVE
    if (order.holdId && order.holdStatus === 'ACTIVE') {
      console.log(`💰 Order has active hold: ${order.holdId}, capturing...`);
      console.log(`💰 Hold Amount to capture: ${order.holdAmount} IQD`);

      captureResult = await captureWalletHold(
        order.holdId,
        order.holdAmount, // Capture the full hold amount (goodsSubtotal only)
        'Order delivered successfully',
        orderId
      );

      if (!captureResult.success) {
        console.error(`❌ WARNING: Failed to capture hold for order ${orderId}:`, captureResult.error);
        // ⚠️ Continue anyway - don't block delivery, but log for manual intervention
        // The driver delivered the order physically, we can't rollback that
      } else {
        console.log(`✅ Hold captured successfully: ${captureResult.capturedAmount} IQD`);
      }
    } else {
      console.log(`ℹ️ No active hold to capture for order ${orderId}`);
      console.log(`   - holdId: ${order.holdId || 'null'}`);
      console.log(`   - holdStatus: ${order.holdStatus || 'null'}`);
    }

    if(captureResult?.success){
      await dynamodb.send(new UpdateCommand({TableName:ORDERS_TABLE,Key:{PK:`ORDER#${orderId}`,SK:'META'},UpdateExpression:'SET holdStatus = :captured, walletFinancialStatus = :captured',ConditionExpression:'driverId = :driverId AND #status = :delivered AND holdId = :holdId',ExpressionAttributeNames:{'#status':'status'},ExpressionAttributeValues:{':captured':'CAPTURED',':driverId':driverId,':delivered':'delivered',':holdId':order.holdId}}));
    }

    
    // Update dispatch job status to completed
    try {
      if (!DISPATCH_JOBS_TABLE) {
        console.log('ℹ️ DISPATCH_JOBS_TABLE not configured - skipping dispatch job update');
      } else {
      const dispatchJobId = `DISPATCH_${orderId}_${Date.now()}`;
      await dynamodb.send(new UpdateCommand({
        TableName: DISPATCH_JOBS_TABLE,
        Key: {
          orderId: orderId,
          SK: 'METADATA'
        },
        UpdateExpression: 'SET #status = :status, completedAt = :completedAt, updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#status': 'status'
        },
        ExpressionAttributeValues: {
          ':status': 'completed',
          ':completedAt': now,
          ':updatedAt': now
        }
      }));
      }
    } catch (dispatchError) {
      console.warn('⚠️ Failed to update dispatch job:', dispatchError);
    }
    
    // Update driver metrics (total trips, completion rate)
    try {
      console.log(`📊 ========================================`);
      console.log(`📊 UPDATING DRIVER METRICS`);
      console.log(`📊 Driver ID: ${driverId}`);
      console.log(`📊 Order ID: ${orderId}`);
      console.log(`📊 Table: ${DRIVER_PERFORMANCE_METRICS_TABLE}`);
      console.log(`📊 ========================================`);
      
      // First, increment counters (CREATE if not exists)
      // ⚠️ CRITICAL: Use separate SET for totalTrips/totalCompleted to handle initialization
      const metricsResult = await dynamodb.send(new UpdateCommand({
        TableName: DRIVER_PERFORMANCE_METRICS_TABLE,
        Key: {
          PK: `DRIVER#${driverId}`,
          SK: 'METRICS'
        },
        UpdateExpression: 'SET totalTrips = if_not_exists(totalTrips, :zero) + :one, totalCompleted = if_not_exists(totalCompleted, :zero) + :one, driverId = :driverId, lastEventType = :eventType, lastEventOrderId = :orderId, lastEventTimestamp = :now, lastCompletedAt = :now, updatedAt = :now',
        ExpressionAttributeValues: {
          ':one': 1,
          ':zero': 0,
          ':driverId': driverId,
          ':eventType': 'ORDER_DELIVERED',
          ':orderId': orderId,
          ':now': now
        },
        ReturnValues: 'ALL_NEW'
      }));
      
      console.log(`📊 After increment - Raw result:`, JSON.stringify(metricsResult.Attributes, null, 2));
      
      // Calculate completion rate: totalCompleted / totalAccepted
      const totalAccepted = metricsResult.Attributes?.totalAccepted || 1;
      const totalCompleted = metricsResult.Attributes?.totalCompleted || 1;
      const totalTrips = metricsResult.Attributes?.totalTrips || 1;
      const newCompletionRate = totalCompleted / totalAccepted;
      
      console.log(`📊 Calculations:`);
      console.log(`   totalAccepted: ${totalAccepted}`);
      console.log(`   totalCompleted: ${totalCompleted}`);
      console.log(`   totalTrips: ${totalTrips}`);
      console.log(`   completionRate: ${newCompletionRate}`);
      
      // Update completion rate with calculated value
      await dynamodb.send(new UpdateCommand({
        TableName: DRIVER_PERFORMANCE_METRICS_TABLE,
        Key: {
          PK: `DRIVER#${driverId}`,
          SK: 'METRICS'
        },
        UpdateExpression: 'SET completionRate = :rate',
        ExpressionAttributeValues: {
          ':rate': newCompletionRate
        }
      }));
      
      console.log(`✅ ========================================`);
      console.log(`✅ METRICS UPDATED SUCCESSFULLY!`);
      console.log(`✅ totalTrips: ${totalTrips}`);
      console.log(`✅ totalCompleted: ${totalCompleted}`);
      console.log(`✅ completionRate: ${newCompletionRate}`);
      console.log(`✅ lastEventOrderId: ${orderId}`);
      console.log(`✅ ========================================`);
    } catch (metricsError) {
      console.error(`❌ ========================================`);
      console.error(`❌ FAILED TO UPDATE METRICS!`);
      console.error(`❌ Error:`, metricsError);
      console.error(`❌ Error name:`, metricsError.name);
      console.error(`❌ Error message:`, metricsError.message);
      console.error(`❌ Driver ID:`, driverId);
      console.error(`❌ Order ID:`, orderId);
      console.error(`❌ Stack:`, metricsError.stack);
      console.error(`❌ ========================================`);
      // لا نرمي الخطأ - نكمل العملية حتى لو فشل تحديث المقاييس
    }
    
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({
        success: true,
        message: 'تم تسليم الطلب بنجاح',
        orderId,
        deliveredAt: now,
        holdCaptured: captureResult?.success || false,
        capturedAmount: captureResult?.capturedAmount || 0,
        cashCollected: cashCollected,
        cashCollectedAmount: cashCollectedAmount
      })
    };
    
  } catch (error) {
    console.error('❌ Error delivering order:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to deliver order',
        message: 'فشل في تسليم الطلب'
      })
    };
  }
}

/**
 * Report store issue
 * POST /driver/orders/:orderId/issue
 * Body: { issueType: string, notes: string }
 */
async function reportStoreIssue(driverId, orderId, body, corsHeaders) {
  try {
    const response=await require('./driver-pickup-issues').recordPickupIssue({db:dynamodb,GetCommand,UpdateCommand,table:ORDERS_TABLE,driverId,orderId,body});
    return {statusCode:response.statusCode,headers:corsHeaders,body:JSON.stringify(response.result)};
  } catch { return {statusCode:503,headers:corsHeaders,body:JSON.stringify({success:false,code:'PICKUP_ISSUE_UNAVAILABLE',message:'تعذر حفظ بلاغ المشكلة؛ أعد المحاولة'})}; }
}

/**
 * Report customer unreachable
 * POST /driver/orders/:orderId/customer-unreachable
 */
async function reportCustomerUnreachable(driverId, orderId, corsHeaders) {
  try {
    console.log(`📵 Driver ${driverId} reporting customer unreachable for order ${orderId}`);
    
    const now = new Date().toISOString();
    
    // Get current attempts count
    const orderResult = await dynamodb.send(new GetCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      }
    }));
    
    if (!orderResult.Item) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Order not found',
          message: 'الطلب غير موجود'
        })
      };
    }
    
    if (['financialSnapshot','commercialPricing','financialAcceptance','financialOutcome','codFinancialEvidence'].some(k=>Object.prototype.hasOwnProperty.call(orderResult.Item,k))) return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'FINANCIAL_RETURN_REQUIRED',message:'يلزم مسار العودة المعتمد؛ الحجز باقٍ حتى تأكيد الإرجاع'})};
    const customerUnreachableAttempts = (orderResult.Item.customerUnreachableAttempts || 0) + 1;
    
    // Update order
    await dynamodb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      UpdateExpression: 'SET customerUnreachableAttempts = :attempts, lastUnreachableAttemptAt = :attemptAt, updatedAt = :updatedAt',
      ExpressionAttributeValues: {
        ':attempts': customerUnreachableAttempts,
        ':attemptAt': now,
        ':updatedAt': now,
        ':driverId': driverId
      },
      ConditionExpression: 'attribute_not_exists(financialSnapshot) AND attribute_not_exists(commercialPricing) AND attribute_not_exists(financialAcceptance) AND attribute_not_exists(financialOutcome) AND attribute_not_exists(codFinancialEvidence) AND driverId = :driverId'
    }));
    
    // If 3+ attempts, initiate cancellation protocol
    if (customerUnreachableAttempts >= 3) {
      await dynamodb.send(new UpdateCommand({
        TableName: ORDERS_TABLE,
        Key: {
          PK: `ORDER#${orderId}`,
          SK: 'META'
        },
        ConditionExpression: 'attribute_not_exists(financialSnapshot) AND attribute_not_exists(commercialPricing) AND attribute_not_exists(financialAcceptance) AND attribute_not_exists(financialOutcome) AND attribute_not_exists(codFinancialEvidence) AND driverId = :driverId',
        UpdateExpression: 'SET #status = :status, cancelledAt = :cancelledAt, cancellationReason = :reason',
        ExpressionAttributeNames: {
          '#status': 'status'
        },
        ExpressionAttributeValues: {
          ':status': 'cancelled',
          ':cancelledAt': now,
          ':reason': 'customer_unreachable',
          ':driverId': driverId
        }
      }));
      
      // Clear driver's current order
      await dynamodb.send(new UpdateCommand({
        TableName: DRIVER_LIVE_STATE_TABLE,
        Key: { driverId },
        UpdateExpression: 'REMOVE currentOrderId SET isAvailable = :available',
        ExpressionAttributeValues: {
          ':available': true
        }
      }));
      
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: JSON.stringify({
          success: true,
          message: 'تم إلغاء الطلب بسبب عدم الوصول للعميل',
          orderId,
          attempts: customerUnreachableAttempts,
          cancelled: true
        })
      };
    }
    
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({
        success: true,
        message: `تم تسجيل المحاولة (${customerUnreachableAttempts}/3)`,
        orderId,
        attempts: customerUnreachableAttempts,
        cancelled: false
      })
    };
    
  } catch (error) {
    console.error('❌ Error reporting customer unreachable:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to report customer unreachable',
        message: 'فشل في الإبلاغ عن عدم الوصول للعميل'
      })
    };
  }
}

/**
 * Cancel order by driver
 * POST /driver/orders/:orderId/cancel-by-driver
 * Body: { reason: string, notes?: string }
 */
async function cancelOrderByDriver(driverId, orderId, body, corsHeaders) {
  try {
    console.log(`❌ Driver ${driverId} cancelling order ${orderId}:`, body);
    
    const now = new Date().toISOString();
    const { reason, notes } = body;
    
    if (!reason) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Missing reason',
          message: 'يجب تحديد سبب الإلغاء'
        })
      };
    }
    
    // ===== STEP 1: Get order to verify ownership and status =====
    const orderResult = await dynamodb.send(new GetCommand({
      TableName: ORDERS_TABLE,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'META'
      },
      ConsistentRead: true
    }));
    
    if (!orderResult.Item) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Order not found',
          message: 'الطلب غير موجود'
        })
      };
    }
    
    const order = orderResult.Item;
    if (['financialSnapshot','commercialPricing','financialAcceptance','financialOutcome','codFinancialEvidence'].some(k=>Object.prototype.hasOwnProperty.call(order,k))) return {statusCode:409,headers:corsHeaders,body:JSON.stringify({success:false,code:'FINANCIAL_CANCELLATION_REQUIRED',message:'يلزم مسار الإلغاء المالي المعتمد'})};

    
    // Verify this order belongs to the driver
    if (order.driverId !== driverId) {
      return {
        statusCode: 403,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Forbidden',
          message: 'هذا الطلب غير مخصص لك'
        })
      };
    }
    
    if (String(order.status).startsWith('canceled') || String(order.status).startsWith('cancelled')) {
      await cleanupFinishedOrder(dynamodb, DRIVER_LIVE_STATE_TABLE, driverId, orderId);
      return {statusCode:200,headers:corsHeaders,body:JSON.stringify({success:true,orderId,message:'تم إلغاء الطلب مسبقًا',holdReleased:order.holdStatus==='RELEASED',newStatus:order.status})};
    }

    // Verify order can be cancelled
    const allowedStatuses = ['accepted', 'heading_to_store', 'arrived_at_store'];
    if (!allowedStatuses.includes(order.status)) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Cannot cancel',
          message: `لا يمكن إلغاء الطلب في حالة ${order.status}`
        })
      };
    }
    
    // ===== STEP 2: Call Order Service (handles Hold release + DB update) =====
    try {
      const orderServiceResult = await callOrderService(
        orderId,
        'driver',
        reason + (notes ? ` - ${notes}` : ''),
        driverId
      );
      
      console.log('✅ Order Service completed:', orderServiceResult);
      
      await cleanupFinishedOrder(dynamodb, DRIVER_LIVE_STATE_TABLE, driverId, orderId);

      // ===== STEP 4: Update driver metrics (cancellation rate) =====
      try {
        await dynamodb.send(new UpdateCommand({
          TableName: DRIVER_PERFORMANCE_METRICS_TABLE,
          Key: {
            PK: `DRIVER#${driverId}`,
            SK: 'METRICS'
          },
          UpdateExpression: 'ADD totalCancelled :one SET cancellationRate = if_not_exists(cancellationRate, :zero) + :increment, updatedAt = :updatedAt',
          ExpressionAttributeValues: {
            ':one': 1,
            ':zero': 0,
            ':increment': 0.01,
            ':updatedAt': now
          }
        }));
      } catch (metricsError) {
        console.warn('⚠️ Failed to update metrics:', metricsError);
      }
      
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: JSON.stringify({
          success: true,
          message: orderServiceResult.holdReleased 
            ? 'تم إلغاء الطلب وإعادة المبلغ المحجوز' 
            : 'تم إلغاء الطلب',
          orderId,
          cancelledAt: now,
          holdReleased: orderServiceResult.holdReleased,
          newStatus: orderServiceResult.newStatus
        })
      };
      
    } catch (orderServiceError) {
      console.error('❌ Order Service failed:', orderServiceError);
      
      const committed = await dynamodb.send(new GetCommand({TableName:ORDERS_TABLE,Key:{PK:`ORDER#${orderId}`,SK:'META'},ConsistentRead:true}));
      if (committed.Item?.driverId===driverId && /^(canceled|cancelled)/.test(committed.Item.status)) {
        await cleanupFinishedOrder(dynamodb, DRIVER_LIVE_STATE_TABLE, driverId, orderId);
        return {statusCode:200,headers:corsHeaders,body:JSON.stringify({success:true,orderId,message:'تم تسجيل الإلغاء؛ تُتابع تسوية المحفظة تلقائيًا',holdReleased:committed.Item.holdStatus==='RELEASED',newStatus:committed.Item.status})};
      }

      // Return error to driver
      return {
        statusCode: 500,
        headers: corsHeaders,
        body: JSON.stringify({
          error: 'Order Service failed',
          message: 'فشل في إلغاء الطلب، يرجى المحاولة مرة أخرى',
          details: orderServiceError.message
        })
      };
    }
    
  } catch (error) {
    console.error('❌ Error cancelling order:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({
        error: 'Failed to cancel order',
        message: 'فشل في إلغاء الطلب'
      })
    };
  }
}



async function readTripSettlement(orderId,sk){
 if(!process.env.WALLET_HOLDS_TABLE)throw Error('SETTLEMENT_READER_UNAVAILABLE');
 return (await dynamodb.send(new GetCommand({TableName:process.env.WALLET_HOLDS_TABLE,Key:{orderId,sk},ConsistentRead:true}))).Item;
}

async function getDriverTrips(driverId, query, headers) {
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 20));
  let startKey;
  if (query.nextToken) {
    try {
      startKey = JSON.parse(Buffer.from(query.nextToken, 'base64url').toString('utf8'));
      if (typeof startKey.PK !== 'string' || typeof startKey.SK !== 'string') throw new Error('Invalid key');
    } catch (_) {
      return { statusCode: 400, headers, body: JSON.stringify({ success: false, error: 'Invalid nextToken' }) };
    }
  }
  let historyFilter;
  try {historyFilter=require('./driver-trip-history').historyFilter(query,driverId);}
  catch {return {statusCode:400,headers,body:JSON.stringify({success:false,error:'Invalid history filter'})};}
  // Existing orders table has no driver index. Preserve DynamoDB's cursor,
  // including pages with no matching history rows.
  let result;
  let cursor = startKey;
  const items = [];
  for (let page = 0; page < 20; page++) {
    result = await dynamodb.send(new ScanCommand({
    TableName: ORDERS_TABLE, Limit: Math.max(1, limit - items.length), ExclusiveStartKey: cursor,
    ConsistentRead: true,
    ...historyFilter
  }));
    items.push(...(result.Items || []));
    cursor = result.LastEvaluatedKey;
    if (!cursor || items.length >= limit) break;
  }
  const trips=[];
  for(let offset=0;offset<items.length;offset+=4)trips.push(...await Promise.all(items.slice(offset,offset+4).map(order=>require('./driver-trip-history').tripWithSettlement(order,normalizeOrderPricingToIqd,toNumber,readTripSettlement))));
  return { statusCode: 200, headers, body: JSON.stringify({ success: true, trips,
    count: trips.length, hasMore: !!result.LastEvaluatedKey,
    nextToken: result.LastEvaluatedKey ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64url') : null
  }) };
}

async function loadRegistrationOptions() {
 const rows=[];let cursor;
 do { const page=await dynamodb.send(new ScanCommand({TableName:REGIONS_TABLE,ExclusiveStartKey:cursor}));rows.push(...(page.Items||[]));cursor=page.LastEvaluatedKey;} while(cursor);
 return registrationOptions(rows);
}
