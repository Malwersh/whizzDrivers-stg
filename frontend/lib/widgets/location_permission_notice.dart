import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';

class DriverLocationAccess {
  const DriverLocationAccess(
      {required this.serviceEnabled, required this.permission});
  final bool serviceEnabled;
  final LocationPermission permission;
  bool get ready => serviceEnabled && permission == LocationPermission.always;
  static Future<DriverLocationAccess> read() async => DriverLocationAccess(
        serviceEnabled: await Geolocator.isLocationServiceEnabled(),
        permission: await Geolocator.checkPermission(),
      );
}

/// Reads real device permission, independently of map position/test coordinates.
/// It requests no permission and does not change availability or dispatch priority.
class LocationPermissionNotice extends StatefulWidget {
  const LocationPermissionNotice(
      {super.key,
      this.readAccess,
      this.openAppSettings,
      this.openLocationSettings});
  final Future<DriverLocationAccess> Function()? readAccess;
  final Future<bool> Function()? openAppSettings;
  final Future<bool> Function()? openLocationSettings;
  @override
  State<LocationPermissionNotice> createState() =>
      _LocationPermissionNoticeState();
}

class _LocationPermissionNoticeState extends State<LocationPermissionNotice>
    with WidgetsBindingObserver {
  DriverLocationAccess? _access;
  bool _error = false, _opening = false;
  int _generation = 0;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _refresh();
  }

  @override
  void dispose() {
    _generation++;
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _refresh();
  }

  Future<void> _refresh() async {
    final generation = ++_generation;
    try {
      final access =
          await (widget.readAccess?.call() ?? DriverLocationAccess.read());
      if (!mounted || generation != _generation) return;
      setState(() {
        _access = access;
        _error = false;
      });
    } catch (_) {
      if (mounted && generation == _generation) {
        setState(() {
          _error = true;
          _access = null;
        });
      }
    }
  }

  Future<void> _openSettings() async {
    if (_opening) return;
    setState(() => _opening = true);
    try {
      final opened = _access?.serviceEnabled == false
          ? await (widget.openLocationSettings?.call() ??
              Geolocator.openLocationSettings())
          : await (widget.openAppSettings?.call() ??
              Geolocator.openAppSettings());
      if (!mounted) return;
      if (!opened) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
            content: Text(
                'تعذر فتح الإعدادات. يمكنك فتحها يدويًا من إعدادات الهاتف.')));
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
            content: Text('تعذر فتح إعدادات الموقع. حاول مجددًا.')));
      }
    } finally {
      if (mounted) {
        setState(() => _opening = false);
        _refresh();
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    if (!_error && (_access == null || _access!.ready)) {
      return const SizedBox.shrink();
    }
    final disabled = _access?.serviceEnabled == false;
    final needsRetry = _error ||
        (!disabled &&
            _access?.permission == LocationPermission.unableToDetermine);
    final foreground = _access?.permission == LocationPermission.whileInUse;
    final title = needsRetry
        ? 'تعذر فحص صلاحيات الموقع'
        : disabled
            ? 'خدمات الموقع متوقفة'
            : foreground
                ? 'الموقع متاح أثناء استخدام التطبيق'
                : 'السماح بالوصول إلى الموقع';
    final description = needsRetry
        ? 'أعد التحقق من حالة الموقع على هاتفك.'
        : disabled
            ? 'فعّل خدمات الموقع من إعدادات الهاتف ليتمكن التطبيق من تحديث موقعك.'
            : foreground
                ? 'يجمع تطبيق سائق شريك وز موقعك الدقيق ويستخدمه لتوزيع طلبات التوصيل وتتبع الرحلة أثناء توفرك للعمل، حتى عندما يكون التطبيق مغلقًا أو قيد الاستخدام في الخلفية. لتفعيل ذلك اختر «دائمًا» أو «السماح طوال الوقت» من صلاحيات الموقع في إعدادات التطبيق.'
                : 'يجمع تطبيق سائق شريك وز موقعك الدقيق ويستخدمه لتوزيع طلبات التوصيل وتتبع الرحلة أثناء توفرك للعمل. عند اختيار «السماح طوال الوقت» يستمر تحديث الموقع حتى عندما يكون التطبيق مغلقًا أو قيد الاستخدام في الخلفية. يمكنك تغيير الإذن من إعدادات الهاتف.';
    const navy = Color(0xFF00296B);
    final actionLabel = _opening
        ? 'جارٍ الفتح…'
        : needsRetry
            ? 'إعادة الفحص'
            : disabled
                ? 'تفعيل'
                : foreground
                    ? 'تفعيل طوال الوقت'
                    : 'تفعيل';

    Future<void> showDisclosure() async {
      await showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        backgroundColor: Colors.white,
        shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
        ),
        builder: (sheetContext) => SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 40,
                    height: 4,
                    decoration: BoxDecoration(
                      color: const Color(0xFFD0D5DD),
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.all(9),
                      decoration: BoxDecoration(
                        color: const Color(0xFFF0F4FA),
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Icon(
                        disabled
                            ? Icons.location_off_outlined
                            : Icons.location_on_outlined,
                        color: navy,
                        size: 22,
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Text(
                        title,
                        style: const TextStyle(
                          color: navy,
                          fontSize: 16,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Text(
                  description,
                  style: const TextStyle(
                    color: Color(0xFF475467),
                    fontSize: 13.5,
                    height: 1.7,
                  ),
                ),
                const SizedBox(height: 18),
                ElevatedButton(
                  style: ElevatedButton.styleFrom(
                    backgroundColor: navy,
                    foregroundColor: Colors.white,
                    padding: const EdgeInsets.symmetric(vertical: 13),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(12),
                    ),
                  ),
                  onPressed: () {
                    Navigator.of(sheetContext).pop();
                    if (needsRetry) {
                      _refresh();
                    } else {
                      _openSettings();
                    }
                  },
                  child: Text(
                    needsRetry
                        ? 'إعادة التحقق'
                        : disabled
                            ? 'فتح إعدادات الموقع'
                            : 'فتح إعدادات التطبيق',
                    style: const TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: const Color(0xFFF4F7FC),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: const Color(0xFFD6DEEB)),
      ),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: _opening ? null : showDisclosure,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
            child: Row(
              children: [
                Icon(
                  disabled
                      ? Icons.location_off_outlined
                      : Icons.location_on_outlined,
                  color: navy,
                  size: 18,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: navy,
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  actionLabel,
                  style: const TextStyle(
                    color: navy,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(width: 2),
                const Icon(
                  Icons.chevron_left_rounded,
                  textDirection: TextDirection.ltr,
                  color: navy,
                  size: 16,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
