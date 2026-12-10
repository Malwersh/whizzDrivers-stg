import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wizz_driver/services/push_notifications_service.dart';
import 'package:wizz_driver/features/notifications/notifications_screen.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('document tap replaces the pending inbox tab and is consumed once',
      () async {
    SharedPreferences.setMockInitialValues({'pendingTabIndexFromPushTap': 4});

    await PushNotificationsService.stashPendingTabFromTap(const RemoteMessage(
      data: {'type': 'driver_document_review_changed', 'action': 'open_wallet'},
    ));

    expect(await PushNotificationsService.consumePendingTabFromTap(), isNull);
    expect(await PushNotificationsService.consumePendingDocumentsFromTap(), isTrue);
    expect(await PushNotificationsService.consumePendingDocumentsFromTap(), isFalse);
  });

  test('notification grouping follows Baghdad day across UTC midnight', () {
    final now = DateTime.parse('2026-10-28T22:00:00Z');
    expect(
        notificationDayLabel({'createdAt': '2026-10-28T21:01:00Z'}, now: now),
        'اليوم');
    expect(
        notificationDayLabel({'createdAt': '2026-10-28T20:59:00Z'}, now: now),
        'أمس');
    expect(notificationDayLabel({'createdAt': 'invalid'}, now: now),
        'إشعارات سابقة');
  });
  test('notification types select their own destinations', () {
    final expected = {
      'wallet_topup_approved': DriverNotificationDestination.wallet,
      'wallet_transfer_completed': DriverNotificationDestination.wallet,
      'driver_document_review_changed': DriverNotificationDestination.documents,
      'driver_review_changed': DriverNotificationDestination.profile,
      'driver_name_change_reviewed': DriverNotificationDestination.profile,
      'driver_return_task_updated': DriverNotificationDestination.trips,
      'support_reply': DriverNotificationDestination.support,
      'new_wave_offer': DriverNotificationDestination.offers,
      'dispatch_offer_closed': DriverNotificationDestination.none,
      'unrecognized_event': DriverNotificationDestination.none,
    };
    for (final entry in expected.entries) {
      expect(DriverNotificationDestination.fromType(entry.key), entry.value);
    }
  });
  testWidgets('document review card opens the documents destination',
      (tester) async {
    DriverNotificationDestination? selected;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: DriverNotificationCard(
          item: const {
            'type': 'driver_document_review_changed',
            'title': 'وثيقة تحتاج إلى تصحيح',
          },
          onOpen: (destination) => selected = destination,
        ),
      ),
    ));

    expect(find.text('عرض الوثائق'), findsOneWidget);
    await tester.tap(find.text('عرض الوثائق'));
    expect(selected, DriverNotificationDestination.documents);
  });

  testWidgets('only offers within their deadline can open the offers screen',
      (tester) async {
    final now = DateTime.now();
    var taps = 0;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: ListView(children: [
          for (final (title, time, closed) in [
            ('عرض سارٍ', now.add(const Duration(minutes: 5)), false),
            ('عرض منتهٍ', now.subtract(const Duration(minutes: 1)), false),
            ('عرض مغلق', now.add(const Duration(minutes: 5)), true),
          ])
            DriverNotificationCard(
              item: {
                'type': 'financial_wave_offer_available',
                'title': title,
                'expiresAt': time.toIso8601String(),
                'closed': closed,
              },
              onOpen: (_) => taps++,
            ),
        ]),
      ),
    ));
    expect(find.text('عرض العروض'), findsOneWidget);
    expect(find.text('انتهت مهلة العرض'), findsOneWidget);
    expect(find.text('أُغلق العرض'), findsOneWidget);
    await tester.tap(find.text('عرض منتهٍ'));
    await tester.tap(find.text('عرض مغلق'));
    expect(taps, 0);
    await tester.tap(find.text('عرض سارٍ'));
    expect(taps, 1);
  });

  testWidgets(
      'long Arabic notification remains readable and tappable on a narrow large-text screen',
      (t) async {
    t.view.physicalSize = const Size(320, 700);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    var tapped = false;
    await t.pumpWidget(MaterialApp(
        home: MediaQuery(
            data: const MediaQueryData(
                size: Size(320, 700), textScaler: TextScaler.linear(2)),
            child: Directionality(
                textDirection: TextDirection.rtl,
                child: Scaffold(
                    body: ListView(children: [
                  DriverNotificationCard(
                      item: {
                        'type': 'wallet_cash_payout',
                        'title': 'تم اعتماد طلب صرف رصيد المحفظة',
                        'body':
                            'راجع حالة طلب الصرف وتفاصيل التسليم النقدي من المحفظة. لا تؤكد الاستلام حتى تستلم المبلغ وتعدّه.',
                        'createdAt': '2026-10-28T12:05:00Z'
                      },
                      onOpen: (destination) {
                        expect(
                            destination, DriverNotificationDestination.wallet);
                        tapped = true;
                      })
                ]))))));
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
    await t.tap(find.text('تم اعتماد طلب صرف رصيد المحفظة'));
    expect(tapped, isTrue);
    expect(find.textContaining('2026-10-28T'), findsNothing);
  });
}
