import 'package:shared_preferences/shared_preferences.dart';
import 'package:uuid/uuid.dart';

/// One stable identifier per installed app, shared by search and push registration.
class DriverOfferDevice {
  static const _key = 'driver_offer_device_v1';
  static Future<String?>? _loading;

  static Future<String?> getId() async {
    final id = await (_loading ??= _load());
    if (id == null) _loading = null;
    return id;
  }

  static Future<String?> _load() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final stored = prefs.getString(_key);
      if (stored != null && stored.isNotEmpty) return stored;
      final id = 'offer-${const Uuid().v4()}';
      return await prefs.setString(_key, id) ? id : null;
    } catch (_) {
      return null;
    }
  }
}
