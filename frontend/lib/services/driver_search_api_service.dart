import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:geolocator/geolocator.dart';
import '../config/environment.dart';
import '../providers/driver_auth_provider.dart';
import 'driver_location_mode.dart';
import 'driver_offer_device.dart';
import 'driver_vehicle_service.dart';

class DriverSearchStartException implements Exception {
  final String message;
  final String? code;
  const DriverSearchStartException(this.message, {this.code});
  @override
  String toString() => message;
}

/// ✨ Driver Search API Service
/// Handles start/stop searching via REST API
class DriverSearchApiService {
  static final ValueNotifier<int> confirmedStopEvents = ValueNotifier<int>(0);

  // API Gateway base URL for driver profile API
  static String get _baseUrl => Environment.apiBaseUrl;
  static const _offersBaseUrl = Environment.driverOffersApiBaseUrl;
  static const _searchBaseUrl = Environment.driverSearchApiBaseUrl;

  static Future<void> _recordConfirmedStop() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove('isSearchingForOffers');
      await prefs.remove('searchEndTime');
    } catch (_) {
      // The mounted home screen can still reflect the server's result.
    }
    confirmedStopEvents.value++;
  }


  /// Distinguish an unavailable profile/session from a real approval refusal.
  static Future<void> checkSearchEligibility({
    http.Client? client,
    Future<String?> Function()? tokenProvider,
  }) async {
    final token =
        await (tokenProvider ?? DriverAuthHelper.getCurrentAccessToken)()
            .timeout(const Duration(seconds: 8));
    if (token == null) {
      throw const DriverSearchStartException(
          'تعذر تجديد جلسة الدخول. أعد تسجيل الدخول.',
          code: 'AUTH_REQUIRED');
    }
    const eligibilityPath = Environment.usesProductionEndpoints
        ? 'search-eligibility'
        : 'me';
    final response = await (client?.get ?? http.get)(
      Uri.parse('$_searchBaseUrl/driver/$eligibilityPath'),
      headers: {'Authorization': 'Bearer $token'},
    ).timeout(const Duration(seconds: 15));
    if (response.statusCode == 401) {
      throw const DriverSearchStartException(
          'تعذر تجديد جلسة الدخول. أعد تسجيل الدخول.',
          code: 'AUTH_REQUIRED');
    }
    if (response.statusCode != 200) {
      throw const DriverSearchStartException(
          'تعذر التحقق من حالة حسابك. حاول مرة أخرى.',
          code: 'PROFILE_UNAVAILABLE');
    }
    final body = jsonDecode(response.body);
    final profile = body is Map ? body['data'] : null;
    if (profile is! Map || profile['isVerified'] is! bool) {
      throw const DriverSearchStartException(
          'تعذر التحقق من حالة حسابك. حاول مرة أخرى.',
          code: 'PROFILE_UNAVAILABLE');
    }
    if (profile['isVerified'] != true) {
      throw const DriverSearchStartException(
          'حسابك بانتظار تحقق الإدارة. يمكنك بدء العمل بعد الموافقة.',
          code: 'APPROVAL_REQUIRED');
    }
    final vehicleEligibility = profile['vehicleEligibility'];
    if (vehicleEligibility is Map && vehicleEligibility['eligible'] == false) {
      final code = vehicleEligibility['code']?.toString();
      if (DriverVehicleService.requiresDocumentAttention(code)) {
        final documents = [
          if (code == 'DRIVER_DOCUMENT_REVIEW_REQUIRED' &&
              profile['drivingLicenseStatus'] is String &&
              profile['drivingLicenseStatus'] != 'APPROVED')
            'إجازة السوق',
          if (code == 'DRIVER_DOCUMENT_REVIEW_REQUIRED' &&
              profile['nationalIdStatus'] is String &&
              profile['nationalIdStatus'] != 'APPROVED')
            'البطاقة الوطنية',
        ];
        throw DriverSearchStartException(
          documents.isEmpty
              ? DriverVehicleService.message(code!)
              : 'تحتاج إلى مراجعة ${documents.join(' و')} قبل استقبال الطلبات.',
          code: code,
        );
      }
    }
  }

  /// Start searching for orders
  ///
  /// This API call:
  /// - Checks driver status (ACTIVE/BANNED/SUSPENDED)
  /// - Determines current region from GPS coordinates
  /// - Verifies WebSocket connection exists
  /// - Updates WizzDriverLiveState with all 18+ fields
  /// - Returns region information and confirmation
  static Future<Map<String, dynamic>> startSearching({
    required double latitude,
    required double longitude,
    Map<String, dynamic>? deviceInfo,
    http.Client? client,
    Future<String?> Function()? tokenProvider,
  }) async {
    try {
      // Get auth token
      final authToken =
          await (tokenProvider ?? DriverAuthHelper.getCurrentAccessToken)();

      if (authToken == null) {
        return {
          'success': false,
          'code': 'AUTH_REQUIRED',
          'message': 'تعذر تجديد جلسة الدخول. أعد تسجيل الدخول.'
        };
      }

      final offerDeviceId = await DriverOfferDevice.getId();
      // Prepare request body
      final body = {
        'lat': latitude,
        'lng': longitude,
        if (offerDeviceId != null) 'offerDeviceId': offerDeviceId,
        if (deviceInfo != null) 'deviceInfo': deviceInfo,
      };

      // Make API call
      final response = await (client?.post ?? http.post)(
        Uri.parse('$_searchBaseUrl/driver/start-searching'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $authToken',
        },
        body: jsonEncode(body),
      ).timeout(const Duration(seconds: 20));

      print('📥 Response status: ${response.statusCode}');

      final data = jsonDecode(response.body);

      if (response.statusCode == 200) {
        return {
          'success': true,
          'data': data,
        };
      } else {
        return {
          'success': false,
          'code': response.statusCode == 401
              ? 'AUTH_REQUIRED'
              : response.statusCode == 400 &&
                      data['code'] == null &&
                      data['message'] == 'لا يمكن تحديد المنطقة من موقعك الحالي'
                  ? 'OUTSIDE_SERVICE_AREA'
                  : data['code'] ??
                      (response.statusCode == 403 &&
                              data['message'] is String &&
                              (data['message'] as String).startsWith(
                                  'تحتاج المركبة أو وثائقك إلى مراجعة')
                          ? 'DRIVER_DOCUMENT_REVIEW_REQUIRED'
                          : null),
          'statusCode': response.statusCode,
          'message': response.statusCode == 401
              ? 'تعذر تجديد جلسة الدخول. أعد تسجيل الدخول.'
              : data['message'] ?? 'فشل في بدء البحث',
          'error': data,
        };
      }
    } catch (e) {
      print('❌ Error in startSearching: $e');
      return {
        'success': false,
        'code': 'CONNECTION_FAILED',
        'message': 'تعذر الاتصال بخدمة استقبال الطلبات. أعد المحاولة.',
      };
    }
  }

  /// Refresh search position using the current authenticated session.
  static Future<bool> refreshSearchPosition({
    required double latitude,
    required double longitude,
    http.Client? client,
    Future<String?> Function()? tokenProvider,
    Map<String, dynamic>? tracking,
  }) async {
    try {
      final token =
          await (tokenProvider ?? DriverAuthHelper.getCurrentAccessToken)()
              .timeout(const Duration(seconds: 8));
      if (token == null) return false;
      final offerDeviceId = await DriverOfferDevice.getId();
      final response = await (client?.post ?? http.post)(
        Uri.parse('$_searchBaseUrl/driver/update-location'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $token'
        },
        body: jsonEncode({'lat': latitude, 'lng': longitude, ...?tracking,
          if (offerDeviceId != null) 'offerDeviceId': offerDeviceId}),
      ).timeout(const Duration(seconds: 10));
      final data = jsonDecode(response.body);
      if (response.statusCode == 403 && data is Map &&
          data['location_updated'] == true && data['searching_stopped'] == true) {
        await _recordConfirmedStop();
        return false;
      }
      final succeeded =
          response.statusCode == 200 && data is Map && data['success'] == true;
      if (!succeeded) {
        debugPrint('Search position refresh failed: HTTP ${response.statusCode}');
      }
      return succeeded;
    } catch (_) {
      print('Search position refresh unavailable; will retry.');
      return false;
    }
  }

  /// Stop searching for orders
  ///
  /// This API call:
  /// - Updates WizzDriverLiveState: isSearching=false, status='offline'
  /// - Keeps WebSocket connection active
  /// - Returns confirmation
  static Future<Map<String, dynamic>> stopSearching(
      {http.Client? client, Future<String?> Function()? tokenProvider}) async {
    try {
      // Get auth token
      final authToken =
          await (tokenProvider ?? DriverAuthHelper.getCurrentAccessToken)();

      if (authToken == null) {
        throw Exception('Authentication required');
      }

      final offerDeviceId = await DriverOfferDevice.getId();
      print('📡 Sending stop-searching request');

      // Make API call
      final response = await (client?.post ?? http.post)(
        Uri.parse('$_searchBaseUrl/driver/stop-searching'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $authToken',
        },
        body: jsonEncode({if (offerDeviceId != null) 'offerDeviceId': offerDeviceId}),
      ).timeout(const Duration(seconds: 20));

      print('📥 Response status: ${response.statusCode}');

      final data = jsonDecode(response.body);

      if (response.statusCode == 200 && data['success'] == true) {
        await _recordConfirmedStop();
        return {
          'success': true,
          'data': data,
        };
      } else {
        return {
          'success': false,
          'message': data['message'] ?? 'فشل في إيقاف البحث',
          'error': data,
        };
      }
    } catch (e) {
      print('❌ Error in stopSearching: $e');
      return {
        'success': false,
        'message': 'خطأ في الاتصال: $e',
      };
    }
  }

  /// 🆕 Accept wave offer
  ///
  /// This API call:
  /// - Sends acceptance to API Gateway
  /// - Handles race conditions (offer already taken)
  /// - Returns success/failure with order details
  static Future<Map<String, dynamic>> acceptWaveOffer({
    required String offerId,
    required String driverId,
    String? financialOrderId,
    int? financialWaveNumber,
  }) async {
    try {
      // Get auth token
      final authToken = await DriverAuthHelper.getCurrentAccessToken();

      if (authToken == null) {
        throw Exception('Authentication required');
      }

      // Prepare request body
      // Extract orderId from offerId (format: OFFER_{orderId}_{driverId}_W{waveNumber})
      String? orderId = financialOrderId;
      if (offerId.startsWith('OFFER_')) {
        final parts = offerId.split('_');
        if (parts.length >= 3) {
          orderId = parts[1]; // Second part is orderId
        }
      }

      final body = {
        'offerId': offerId,
        'driverId': driverId,
        if (orderId != null) 'orderId': orderId,
        if (financialWaveNumber != null) 'waveNumber': financialWaveNumber,
      };

      // Make API call to API Gateway (CORRECT ENDPOINT)
      final response = await http.post(
        Uri.parse('$_offersBaseUrl/driver/accept-wave-offer'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $authToken',
        },
        body: jsonEncode(body),
      );

      print('📥 Response status: ${response.statusCode}');

      final data = jsonDecode(response.body);

      if (response.statusCode == 200 && data['success'] == true) {
        return {
          'success': true,
          'data': data,
          'message': data['message'] ?? 'تم قبول الطلب بنجاح',
        };
      } else {
        // Handle specific error cases
        String errorMessage = data['message'] ?? 'فشل في قبول العرض';

        if (errorMessage.contains('already accepted') ||
            errorMessage.contains('تم قبوله من قبل')) {
          errorMessage = 'عذراً، تم قبول هذا الطلب من سائق آخر';
        } else if (errorMessage.contains('expired') ||
            errorMessage.contains('منتهي')) {
          errorMessage = 'انتهى وقت هذا العرض';
        }

        return {
          'success': false,
          'message': errorMessage,
          'error': data,
        };
      }
    } catch (e) {
      print('❌ Error in acceptWaveOffer: $e');
      return {
        'success': false,
        'message': 'خطأ في الاتصال: $e',
      };
    }
  }

  /// 🆕 Reject Wave Offer
  static Future<Map<String, dynamic>> rejectWaveOffer({
    required String offerId,
    required String driverId,
    String? reason,
    String? financialOrderId,
    int? financialWaveNumber,
  }) async {
    try {
      // Get auth token
      final authToken = await DriverAuthHelper.getCurrentAccessToken();

      if (authToken == null) {
        throw Exception('Authentication required');
      }

      // Extract orderId from offerId (format: OFFER_{orderId}_{driverId}_W{waveNumber})
      String? orderId = financialOrderId;
      if (offerId.startsWith('OFFER_')) {
        final parts = offerId.split('_');
        if (parts.length >= 3) {
          orderId = parts[1]; // Second part is orderId
        }
      }

      // Prepare request body
      final body = {
        'offerId': offerId,
        'driverId': driverId,
        if (orderId != null) 'orderId': orderId,
        if (financialWaveNumber != null) 'waveNumber': financialWaveNumber,
        'reason': reason ?? 'driver_declined',
      };

      // Make API call to API Gateway (SAME AS ACCEPT - DriverAPI_v2)
      final response = await http.post(
        Uri.parse('$_offersBaseUrl/driver/reject-wave-offer'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $authToken',
        },
        body: jsonEncode(body),
      );

      print('📥 Response status: ${response.statusCode}');

      final data = jsonDecode(response.body);

      if (response.statusCode == 200 && data['success'] == true) {
        return {
          'success': true,
          'data': data,
          'message': data['message'] ?? 'تم رفض الطلب',
        };
      } else {
        String errorMessage = data['message'] ?? 'فشل في رفض العرض';

        return {
          'success': false,
          'message': errorMessage,
          'error': data,
        };
      }
    } catch (e) {
      print('❌ Error in rejectWaveOffer: $e');
      return {
        'success': false,
        'message': 'خطأ في الاتصال: $e',
      };
    }
  }

  /// Get current GPS position with proper permissions handling
  static Future<Position?> getCurrentPosition() async {
    try {
      if (await DriverLocationMode.usesFixedTestPosition()) {
        final position = Position(
          latitude: Environment.testLatitude,
          longitude: Environment.testLongitude,
          timestamp: DateTime.now(),
          accuracy: 0,
          altitude: 0,
          altitudeAccuracy: 0,
          heading: 0,
          headingAccuracy: 0,
          speed: 0,
          speedAccuracy: 0,
        );
        print('🧪 Test position: ${position.latitude}, ${position.longitude}');
        return position;
      }
      // Check permission
      LocationPermission permission = await Geolocator.checkPermission();

      if (permission == LocationPermission.denied) {
        permission = await Geolocator.requestPermission();
        if (permission == LocationPermission.denied) {
          print('❌ Location permission denied');
          return null;
        }
      }

      if (permission == LocationPermission.deniedForever) {
        print('❌ Location permission denied forever');
        return null;
      }

      // Get position
      final position = await Geolocator.getCurrentPosition(
        desiredAccuracy: LocationAccuracy.high,
      );

      print('📍 Current position: ${position.latitude}, ${position.longitude}');
      return position;
    } catch (e) {
      print('❌ Error getting position: $e');
      return null;
    }
  }

  static Future<bool> acknowledgeDisplayedOffer(
      String orderId, String offerId) async {
    try {
      final token = await DriverAuthHelper.getCurrentAccessToken();
      if (token == null) return false;
      final response = await http
          .post(Uri.parse('${Environment.driverOffersApiBaseUrl}/driver/offers/displayed'),
              headers: {
                'Authorization': 'Bearer $token',
                'Content-Type': 'application/json'
              },
              body: jsonEncode({'orderId': orderId, 'offerId': offerId}))
          .timeout(const Duration(seconds: 5));
      if (response.statusCode != 200) return false;
      return jsonDecode(response.body)['acknowledged'] == true;
    } catch (_) {
      return false;
    }
  }

  static Future<Map<String, dynamic>?> getDriverPerformance() async {
    try {
      final token = await DriverAuthHelper.getCurrentAccessToken();
      if (token == null) return null;
      final response = await http
          .get(Uri.parse('$_searchBaseUrl/driver/performance?rules=4'), headers: {
        'Authorization': 'Bearer $token',
        'Accept': 'application/json'
      }).timeout(const Duration(seconds: 25));
      if (await DriverAuthHelper.getCurrentAccessToken() != token ||
          response.statusCode != 200) return null;
      final body = jsonDecode(response.body);
      return body is Map<String, dynamic> &&
              [
                'OBSERVED_DRIVER_PERFORMANCE_V1',
                'OBSERVED_DRIVER_PERFORMANCE_V2',
                'OBSERVED_DRIVER_PERFORMANCE_V3',
                'OBSERVED_DRIVER_PERFORMANCE_V4'
              ].contains(body['rulesVersion'])
          ? body
          : null;
    } catch (_) {
      return null;
    }
  }

  /// 📊 Get driver performance metrics
  /// Returns acceptance rate, response rate, and other stats
  static Future<Map<String, dynamic>?> getDriverMetrics() async {
    try {
      // Get auth token
      final authToken = await DriverAuthHelper.getCurrentAccessToken();

      if (authToken == null) {
        throw Exception('Authentication required');
      }

      print('📡 Fetching driver metrics...');

      // Make API call
      final response = await http.get(
        Uri.parse('$_baseUrl/driver/metrics'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $authToken',
        },
      );

      print('📥 Metrics response status: ${response.statusCode}');

      if (response.statusCode == 200) {
        final data = jsonDecode(response.body);
        print('✅ Metrics fetched: $data');
        return data;
      } else {
        print('❌ Failed to fetch metrics: ${response.body}');
        return null;
      }
    } catch (e) {
      print('❌ Error fetching driver metrics: $e');
      return null;
    }
  }
}
