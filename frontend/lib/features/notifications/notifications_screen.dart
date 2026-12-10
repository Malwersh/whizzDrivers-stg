import '../../services/push_notifications_service.dart';
import '../more/screens/vehicle_info_screen.dart';
import 'dart:async';
import '../../providers/driver_auth_provider.dart';
import '../../services/wallet_api_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../wallet/providers/wallet_provider.dart';
import '../../providers/riverpod/tab_provider.dart';
import '../../services/trips_service.dart';
import '../more/screens/account_details_screen.dart';
import '../more/screens/live_chat_screen.dart';
import '../trips/trip_detail_screen.dart';

const _ink = Color(0xFF00296B);

class NotificationsScreen extends ConsumerStatefulWidget {
  const NotificationsScreen({super.key});
  @override
  ConsumerState<NotificationsScreen> createState() =>
      _NotificationsScreenState();
}

class _NotificationsScreenState extends ConsumerState<NotificationsScreen> {
  final _older = <Map<String, dynamic>>[];
  String? _cursor, _owner;
  bool _loadingOlder = false, _hasLoadedOlder = false, _olderFailed = false;
  int _generation = 0;
  Timer? _expiryTimer;
  DateTime? _expiry;

  void _resetPages() {
    _generation++;
    _older.clear();
    _cursor = null;
    _hasLoadedOlder = _loadingOlder = _olderFailed = false;
  }

  Future<void> _loadOlder(String cursor) async {
    if (_loadingOlder) return;
    final generation = _generation;
    setState(() {
      _loadingOlder = true;
      _olderFailed = false;
    });
    try {
      final page =
          await WalletApiService().getWalletNotifications(cursor: cursor);
      if (!mounted || generation != _generation) return;
      setState(() {
        _older.addAll(page.items);
        _hasLoadedOlder = true;
        _cursor = page.nextCursor == cursor ? null : page.nextCursor;
      });
    } catch (_) {
      if (mounted && generation == _generation) {
        setState(() => _olderFailed = true);
      }
    } finally {
      if (mounted && generation == _generation) {
        setState(() => _loadingOlder = false);
      }
    }
  }

  void _scheduleExpiry(List<Map<String, dynamic>> items) {
    final now = DateTime.now();
    DateTime? next;
    for (final item in items) {
      final expiry = DateTime.tryParse('${item['expiresAt'] ?? ''}');
      if (expiry != null &&
          expiry.isAfter(now) &&
          (next == null || expiry.isBefore(next))) {
        next = expiry;
      }
    }
    if (next == _expiry) return;
    _expiryTimer?.cancel();
    _expiry = next;
    if (next == null) return;
    _expiryTimer = Timer(next.difference(now), () {
      if (mounted) setState(() => _expiry = null);
    });
  }

  @override
  void dispose() {
    _expiryTimer?.cancel();
    super.dispose();
  }

  Future<void> _openNotification(
    BuildContext context,
    Map<String, dynamic> item,
    DriverNotificationDestination destination,
  ) async {
    switch (destination) {
      case DriverNotificationDestination.wallet:
        ref.read(walletRefreshProvider.notifier).state++;
        ref.read(selectedTabProvider.notifier).state = DriverTabs.wallet;
      case DriverNotificationDestination.documents:
        await Navigator.of(context).push(MaterialPageRoute<void>(
          builder: (_) => const VehicleInfoScreen(),
        ));
      case DriverNotificationDestination.profile:
        await Navigator.of(context).push(MaterialPageRoute<void>(
          builder: (_) => const AccountDetailsScreen(),
        ));
      case DriverNotificationDestination.support:
        await Navigator.of(context).push(MaterialPageRoute<void>(
          builder: (_) => const LiveChatScreen(),
        ));
      case DriverNotificationDestination.trips:
        final orderId = _returnOrderId(item);
        if (orderId != null) {
          try {
            final trip = await TripsService.fetchTrip(orderId);
            if (!context.mounted) return;
            if (trip.orderId == orderId) {
              await Navigator.of(context).push(MaterialPageRoute<void>(
                builder: (_) => TripDetailScreen(trip: trip),
              ));
              return;
            }
          } catch (_) {
            // Older trips and unavailable links still lead to the trip list.
          }
        }
        if (context.mounted) {
          ref.read(selectedTabProvider.notifier).state = DriverTabs.trips;
        }
      case DriverNotificationDestination.offers:
        if (_offerEnded(item)) return;
        ref.read(selectedTabProvider.notifier).state = DriverTabs.home;
      case DriverNotificationDestination.none:
        break;
    }
  }

  @override
  Widget build(BuildContext context) {
    final owner = ref.watch(currentDriverIdProvider).asData?.value;
    if (_owner != owner) {
      _resetPages();
      _owner = owner;
    }
    ref.listen(selectedTabProvider, (previous, next) {
      if (previous != next && next == DriverTabs.notifications) {
        ref.invalidate(walletNotificationsProvider);
      }
    });
    final notifications = ref.watch(walletNotificationsProvider);
    Future<void> refresh() async {
      setState(_resetPages);
      ref.invalidate(walletNotificationsProvider);
      try {
        await ref.read(walletNotificationsProvider.future);
      } catch (_) {
        // The provider renders the retry state.
      }
    }

    return Scaffold(
      backgroundColor: const Color(0xFFF5F7FB),
      appBar: AppBar(
          backgroundColor: Colors.white,
          surfaceTintColor: Colors.transparent,
          centerTitle: true,
          title: const Text('الإشعارات',
              style: TextStyle(
                  color: _ink, fontSize: 20, fontWeight: FontWeight.w600)),
          actions: [
            IconButton(
                tooltip: 'تحديث الإشعارات',
                onPressed: refresh,
                icon: const Icon(Icons.refresh_rounded, color: _ink))
          ]),
      body: notifications.when(
        loading: () =>
            const Center(child: CircularProgressIndicator(color: _ink)),
        error: (_, __) => Center(
            child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  const Icon(Icons.cloud_off_outlined, color: _ink, size: 38),
                  const SizedBox(height: 12),
                  const Text('تعذر تحميل الإشعارات',
                      style: TextStyle(color: _ink)),
                  TextButton(
                      onPressed: refresh,
                      child: const Text('إعادة المحاولة',
                          style: TextStyle(color: _ink)))
                ]))),
        data: (page) {
          final cursor = _hasLoadedOlder ? _cursor : page.nextCursor;
          final ids = <Object>{};
          final items = [
            for (final item in [...page.items, ..._older])
              if (item['eventId'] == null || ids.add(item['eventId'])) item,
          ];
          final closedOffers = {
            for (final item in items)
              if (item['type'] == 'dispatch_offer_closed' &&
                  item['offerId'] != null)
                item['offerId'],
          };
          final offerIds = {
            for (final item in items)
              if (item['offerId'] != null &&
                  DriverNotificationDestination.fromType('${item['type']}') ==
                      DriverNotificationDestination.offers)
                item['offerId'],
          };
          final sorted = [
            for (final item in items)
              if (item['type'] != 'dispatch_offer_closed' ||
                  !offerIds.contains(item['offerId']))
                if (DriverNotificationDestination.fromType('${item['type']}') ==
                        DriverNotificationDestination.offers &&
                    closedOffers.contains(item['offerId']))
                  {...item, 'closed': true}
                else
                  item,
          ]..sort(
              (a, b) => _notificationDate(b).compareTo(_notificationDate(a)));
          _scheduleExpiry(sorted);
          String? previous;
          return RefreshIndicator(
              onRefresh: refresh,
              color: _ink,
              child: ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
                  children: [
                    Padding(
                        padding: const EdgeInsets.symmetric(vertical: 10),
                        child: Row(children: [
                          const Expanded(
                              child: Text('آخر التحديثات',
                                  style: TextStyle(
                                      color: _ink,
                                      fontSize: 17,
                                      fontWeight: FontWeight.w600))),
                          if (sorted.isNotEmpty)
                            Text('${sorted.length} إشعار',
                                style: const TextStyle(
                                    color: Color(0xFF66758D), fontSize: 12))
                        ])),
                    if (sorted.isEmpty && cursor == null)
                      const Padding(
                          padding: EdgeInsets.symmetric(vertical: 70),
                          child: Column(children: [
                            Icon(Icons.notifications_none_rounded,
                                size: 52, color: Color(0xFF8B99AD)),
                            SizedBox(height: 16),
                            Text('لا توجد إشعارات بعد',
                                style: TextStyle(
                                    color: _ink,
                                    fontSize: 17,
                                    fontWeight: FontWeight.w600)),
                            SizedBox(height: 8),
                            Text('ستظهر التحديثات المرسلة إلى حساب السائق هنا.',
                                style: TextStyle(color: Color(0xFF66758D)),
                                textAlign: TextAlign.center)
                          ])),
                    for (final item in sorted) ...[
                      if (previous != notificationDayLabel(item))
                        Padding(
                            padding: const EdgeInsets.only(top: 14, bottom: 10),
                            child: Text(previous = notificationDayLabel(item),
                                style: const TextStyle(
                                    color: Color(0xFF66758D),
                                    fontSize: 13,
                                    fontWeight: FontWeight.w600))),
                      DriverNotificationCard(
                        item: item,
                        onOpen: (destination) =>
                            _openNotification(context, item, destination),
                      ),
                    ],
                    if (cursor != null)
                      TextButton(
                        onPressed:
                            _loadingOlder ? null : () => _loadOlder(cursor),
                        child: Text(_loadingOlder
                            ? 'جارٍ تحميل الإشعارات…'
                            : _olderFailed
                                ? 'تعذر التحميل · إعادة المحاولة'
                                : 'تحميل الإشعارات الأقدم'),
                      ),
                  ]));
        },
      ),
    );
  }
}

DateTime _notificationDate(Map item) =>
    DateTime.tryParse('${item['createdAt'] ?? ''}')?.toUtc() ??
    DateTime.fromMillisecondsSinceEpoch(0, isUtc: true);
String notificationDayLabel(Map item, {DateTime? now}) {
  if (DateTime.tryParse('${item['createdAt'] ?? ''}') == null)
    return 'إشعارات سابقة';
  final d = _notificationDate(item).add(const Duration(hours: 3));
  final n = (now ?? DateTime.now()).toUtc().add(const Duration(hours: 3));
  final days = DateTime.utc(n.year, n.month, n.day)
      .difference(DateTime.utc(d.year, d.month, d.day))
      .inDays;
  if (days == 0) return 'اليوم';
  if (days == 1) return 'أمس';
  return '${d.day}/${d.month}/${d.year}';
}

enum DriverNotificationDestination {
  wallet('عرض المحفظة', 'تحديث المحفظة', Icons.account_balance_wallet_outlined),
  documents('عرض الوثائق', 'تحديث وثائق السائق', Icons.description_outlined),
  profile('عرض الملف الشخصي', 'تحديث الملف الشخصي', Icons.person_outline),
  trips('عرض رحلاتي', 'تحديث الرحلة', Icons.route_outlined),
  support('فتح الدعم', 'رد من الدعم', Icons.chat_bubble_outline),
  offers('عرض العروض', 'تحديث العروض', Icons.local_offer_outlined),
  none(null, 'إشعار', Icons.notifications_outlined);

  const DriverNotificationDestination(this.actionLabel, this.title, this.icon);

  final String? actionLabel;
  final String title;
  final IconData icon;

  static DriverNotificationDestination fromType(String type) => switch (type) {
        'wallet_cash_payout' ||
        'wallet_topup_approved' ||
        'wallet_topup_rejected' ||
        'wallet_sandbox_payment_succeeded' ||
        'wallet_transfer_completed' ||
        'wallet_cod_lifecycle' ||
        'driver_exception_financial_updated' =>
          wallet,
        'driver_document_review_changed' => documents,
        'driver_review_changed' || 'driver_name_change_reviewed' => profile,
        'driver_return_task_updated' => trips,
        'support_reply' => support,
        'new_wave_offer' ||
        'wave_offer' ||
        'priority_order_offer' ||
        'financial_wave_offer_available' =>
          offers,
        _ => none,
      };
}

bool _offerEnded(Map item) {
  if (item['closed'] == true) return true;
  final expires = DateTime.tryParse('${item['expiresAt'] ?? ''}');
  return expires == null || !expires.isAfter(DateTime.now());
}

String? _returnOrderId(Map item) {
  final orderId = item['orderId'];
  return item['type'] == 'driver_return_task_updated' &&
          orderId is String &&
          RegExp(r'^[A-Za-z0-9][A-Za-z0-9_:#.-]{0,149}$').hasMatch(orderId)
      ? orderId
      : null;
}

class DriverNotificationCard extends StatelessWidget {
  const DriverNotificationCard(
      {super.key, required this.item, required this.onOpen});
  final Map item;
  final ValueChanged<DriverNotificationDestination> onOpen;

  @override
  Widget build(BuildContext context) {
    final type = '${item['type'] ?? ''}',
        title = '${item['title'] ?? ''}'.trim(),
        body = '${item['body'] ?? ''}'.trim();
    final destination = PushNotificationsService.isDocumentsEvent(
            {'type': type, 'action': item['action']})
        ? DriverNotificationDestination.documents
        : DriverNotificationDestination.fromType(type);
    final offer = destination == DriverNotificationDestination.offers;
    final expired = offer && _offerEnded(item);
    final action = expired
        ? null
        : _returnOrderId(item) == null
            ? destination.actionLabel
            : 'عرض تفاصيل الرحلة';
    final color = type == 'wallet_topup_rejected'
        ? const Color(0xFFB76627)
        : type == 'wallet_topup_approved'
            ? const Color(0xFF20856D)
            : _ink;
    final icon = switch (type) {
      'wallet_cash_payout' => Icons.payments_outlined,
      'wallet_transfer_completed' => Icons.swap_horiz_rounded,
      _ => destination.icon,
    };
    final date = DateTime.tryParse('${item['createdAt'] ?? ''}')
        ?.toUtc()
        .add(const Duration(hours: 3));
    final time = date == null
        ? null
        : '${date.hour % 12 == 0 ? 12 : date.hour % 12}:${date.minute.toString().padLeft(2, '0')} ${date.hour < 12 ? 'ص' : 'م'}';
    return Padding(
        padding: const EdgeInsets.only(bottom: 10),
        child: Material(
            color: Colors.white,
            shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(18),
                side: const BorderSide(color: Color(0xFFE7EBF2))),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
                onTap: action == null ? null : () => onOpen(destination),
                child: Padding(
                    padding: const EdgeInsets.all(15),
                    child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Container(
                              width: 42,
                              height: 42,
                              decoration: BoxDecoration(
                                  color: color.withValues(alpha: .08),
                                  borderRadius: BorderRadius.circular(13)),
                              child: Icon(icon, color: color, size: 23)),
                          const SizedBox(width: 12),
                          Expanded(
                              child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                Text(title.isEmpty ? destination.title : title,
                                    style: const TextStyle(
                                        color: _ink,
                                        fontSize: 15,
                                        fontWeight: FontWeight.w600,
                                        height: 1.5)),
                                if (body.isNotEmpty)
                                  Padding(
                                      padding: const EdgeInsets.only(top: 5),
                                      child: Text(body,
                                          style: const TextStyle(
                                              color: Color(0xFF53627B),
                                              fontSize: 13,
                                              height: 1.7))),
                                if (offer)
                                  Padding(
                                    padding: const EdgeInsets.only(top: 6),
                                    child: Text(
                                        expired
                                            ? item['closed'] == true
                                                ? 'أُغلق العرض'
                                                : 'انتهت مهلة العرض'
                                            : 'ضمن مهلة العرض',
                                        style: const TextStyle(
                                            fontSize: 12, color: _ink)),
                                  ),
                                const SizedBox(height: 10),
                                Wrap(
                                    alignment: WrapAlignment.spaceBetween,
                                    crossAxisAlignment:
                                        WrapCrossAlignment.center,
                                    spacing: 12,
                                    runSpacing: 8,
                                    children: [
                                      if (time != null)
                                        Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              const Icon(
                                                  Icons.access_time_rounded,
                                                  size: 13,
                                                  color: Color(0xFF8592A8)),
                                              const SizedBox(width: 4),
                                              Text(time,
                                                  style: const TextStyle(
                                                      color: Color(0xFF8592A8),
                                                      fontSize: 11))
                                            ]),
                                      if (action != null)
                                        Row(
                                            mainAxisSize: MainAxisSize.min,
                                            children: [
                                              Flexible(
                                                  child: Text(action,
                                                      style: const TextStyle(
                                                          color: _ink,
                                                          fontSize: 12,
                                                          fontWeight: FontWeight
                                                              .w500))),
                                              const SizedBox(width: 3),
                                              const Icon(Icons.chevron_left,
                                                  size: 16, color: _ink)
                                            ])
                                    ])
                              ]))
                        ])))));
  }
}
