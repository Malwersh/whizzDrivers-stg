import '../../services/driver_selfie_capture.dart';
import '../../services/document_upload_service.dart';
import '../../legal/application_legal_service.dart';
import '../../services/driver_offer_audio.dart';
import '../../legal/application_legal_screen.dart';
import '../../providers/riverpod/tab_provider.dart';
import 'screens/driver_quality_screen.dart';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../providers/riverpod/services_provider.dart';

import '../../design_system/app_colors.dart';
import '../../design_system/colors.dart';
import '../../l10n/app_localizations.dart';
import '../../models/driver_profile.dart';
import '../../services/driver_service.dart';
import '../earnings/earnings_screen.dart';
import '../wallet/screens/wallet_home_screen.dart';
import 'screens/account_details_screen.dart';
import 'screens/driver_performance_screen.dart';
import 'screens/live_chat_screen.dart';
import 'screens/vehicle_info_screen.dart';

class MoreTab extends ConsumerStatefulWidget {
  final ValueChanged<bool>? onDashStatusChanged;
  final bool isDashing;
  final Future<DriverProfile?> Function()? loadProfile;

  const MoreTab(
      {super.key,
      this.onDashStatusChanged,
      this.isDashing = false,
      this.loadProfile});

  @override
  ConsumerState<MoreTab> createState() => _MoreTabState();
}

class _MoreTabState extends ConsumerState<MoreTab> with WidgetsBindingObserver {
  final _photoButtonKey = GlobalKey();
  DriverProfile? _driverProfile;
  bool _isLoading = true;
  bool _didRetryLoad = false;
  int _profileRequest = 0;
  bool? _offerSoundEnabled;
  bool _savingOfferSound = false;

  Future<void> _loadOfferSound() async {
    try {
      final enabled = await DriverOfferAudio.isEnabled();
      if (mounted) setState(() => _offerSoundEnabled = enabled);
    } catch (_) {
      if (mounted) _showSoundSettingsError();
    }
  }

  Future<void> _setOfferSound(bool enabled) async {
    setState(() => _savingOfferSound = true);
    try {
      await DriverOfferAudio.setEnabled(enabled);
      if (mounted) setState(() => _offerSoundEnabled = enabled);
    } catch (_) {
      if (mounted) _showSoundSettingsError();
    } finally {
      if (mounted) setState(() => _savingOfferSound = false);
    }
  }

  void _showSoundSettingsError() {
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('تعذر تحديث إعداد صوت العروض.')),
    );
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _loadDriverProfile();
    _loadOfferSound();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && mounted) {
      _loadDriverProfile(silent: true);
    }
  }

  Future<void> _loadDriverProfile({bool silent = false}) async {
    final request = ++_profileRequest;
    try {
      if (mounted && !silent) {
        setState(() {
          _isLoading = true;
        });
      }
      final profile = await (widget.loadProfile?.call() ??
          DriverService.getDriverProfile());
      if (!mounted || request != _profileRequest) return;
      setState(() {
        if (profile != null || !silent) _driverProfile = profile;
        _isLoading = false;
      });

      // If the first fetch happened before the auth session was fully restored,
      // we can end up with null here. Retry once after a short delay.
      if (profile == null && !_didRetryLoad && mounted) {
        _didRetryLoad = true;
        await Future.delayed(const Duration(milliseconds: 900));
        if (mounted) {
          await _loadDriverProfile();
        }
      }
    } catch (e) {
      if (!mounted || request != _profileRequest) return;
      setState(() {
        _isLoading = false;
      });
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('تعذر تحميل بيانات الحساب. حاول التحديث مجددًا.'),
            backgroundColor: AppColors.error,
          ),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final localizations = AppLocalizations.of(context)!;
    ref.listen(driverPhotoSettingsRequestProvider, (_, __) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final target = _photoButtonKey.currentContext;
        if (mounted && target != null) {
          Scrollable.ensureVisible(target, alignment: .35);
        }
      });
    });

    return Scaffold(
      backgroundColor: _headerBackground,
      body: AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle.dark,
        child: SafeArea(
          bottom: false,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _buildPageHeading(),
              Expanded(
                child: ColoredBox(
                  color: Colors.white,
                  child: _isLoading
                      ? const Center(
                          child: CircularProgressIndicator(
                            valueColor: AlwaysStoppedAnimation<Color>(
                              HadhirColors.secondary,
                            ), // Green loading indicator
                          ),
                        )
                      : RefreshIndicator(
                          onRefresh: _loadDriverProfile,
                          child: SingleChildScrollView(
                            physics: const AlwaysScrollableScrollPhysics(),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                _buildProfileHeader(),
                                _buildSection(
                                  title: localizations.driverTools,
                                  items: [
                                    _buildMenuItem(
                                      icon: Icons.account_balance_wallet,
                                      title: localizations.wallet,
                                      subtitle:
                                          localizations.viewEarningsAndBalance,
                                      iconColor: HadhirColors
                                          .secondary, // Green accent for wallet
                                      onTap: () {
                                        Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (context) =>
                                                const WalletHomeScreen(),
                                          ),
                                        );
                                      },
                                    ),
                                    _buildMenuItem(
                                      icon: Icons.attach_money_outlined,
                                      title: localizations.earnings,
                                      subtitle: localizations
                                          .viewDailyAndWeeklyEarnings,
                                      iconColor: HadhirColors
                                          .secondary, // Green accent for earnings
                                      onTap: () {
                                        Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (context) =>
                                                const EarningsScreen(),
                                          ),
                                        );
                                      },
                                    ),
                                    _buildMenuItem(
                                      icon: Icons.insights_outlined,
                                      title: 'أدائي',
                                      subtitle:
                                          'معدلات الأداء وتقييمات العملاء',
                                      onTap: () => Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (_) =>
                                                const DriverPerformanceScreen(),
                                          )),
                                    ),
                                    _buildMenuItem(
                                      icon: Icons.shield_outlined,
                                      title: 'الجودة والسلامة',
                                      subtitle: 'الملاحظات والاعتراضات',
                                      onTap: () => Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                              builder: (_) =>
                                                  const DriverQualityScreen())),
                                    ),
                                  ],
                                ),
                                _buildSection(
                                  title: 'المركبات',
                                  items: [
                                    _buildMenuItem(
                                      icon: Icons.directions_car_outlined,
                                      title: 'مركباتي',
                                      iconColor: HadhirColors
                                          .darkGray, // Dark gray for sub-items
                                      onTap: () {
                                        Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (context) =>
                                                const VehicleInfoScreen(),
                                          ),
                                        );
                                      },
                                    ),
                                  ],
                                ),
                                _buildSection(
                                  title: localizations.support,
                                  items: [
                                    _buildMenuItem(
                                      icon: Icons.chat_bubble_outline,
                                      title: localizations.liveChat,
                                      subtitle:
                                          localizations.chatWithOurSupportTeam,
                                      iconColor: HadhirColors
                                          .secondary, // Green accent for support
                                      onTap: () {
                                        Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                            builder: (context) =>
                                                const LiveChatScreen(),
                                          ),
                                        );
                                      },
                                    ),
                                  ],
                                ),
                                _buildSection(
                                  title: localizations.legal,
                                  items: [
                                    _buildMenuItem(
                                        icon: Icons.policy_outlined,
                                        title: 'سياسة الاستخدام',
                                        onTap: () => Navigator.push(
                                            context,
                                            MaterialPageRoute(
                                                builder: (_) =>
                                                    const ApplicationLegalScreen(
                                                        documentId: 'USAGE')))),
                                    _buildMenuItem(
                                        icon: Icons.assignment_return_outlined,
                                        title: 'التعذر والعودة والسلامة',
                                        onTap: () => Navigator.push(
                                            context,
                                            MaterialPageRoute(
                                                builder: (_) =>
                                                    const ApplicationLegalScreen(
                                                        documentId:
                                                            'CANCELLATION')))),
                                    _buildMenuItem(
                                      icon: Icons.description_outlined,
                                      title: localizations.termsOfService,
                                      onTap: () => Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                              builder: (_) =>
                                                  const ApplicationLegalScreen(
                                                      documentId: 'TERMS'))),
                                    ),
                                    _buildMenuItem(
                                      icon: Icons.privacy_tip_outlined,
                                      title: localizations.privacyPolicy,
                                      onTap: () => Navigator.push(
                                          context,
                                          MaterialPageRoute(
                                              builder: (_) =>
                                                  const ApplicationLegalScreen(
                                                      documentId: 'PRIVACY'))),
                                    ),
                                  ],
                                ),
                                _buildSection(
                                  title: localizations.app,
                                  items: [
                                    SwitchListTile(
                                      secondary:
                                          const Icon(Icons.volume_up_outlined),
                                      title:
                                          const Text('صوت العروض داخل التطبيق'),
                                      value: _offerSoundEnabled ?? false,
                                      onChanged: _offerSoundEnabled == null ||
                                              _savingOfferSound
                                          ? null
                                          : _setOfferSound,
                                    ),
                                    _buildMenuItem(
                                      icon: Icons.info_outline,
                                      title: localizations.about,
                                      subtitle: 'معلومات تطبيق السائق',
                                      iconColor: HadhirColors
                                          .darkGray, // Dark gray for sub-items
                                      onTap: () {
                                        _showAboutDialog();
                                      },
                                    ),
                                  ],
                                ),
                                Padding(
                                    padding: const EdgeInsets.fromLTRB(
                                        20, 20, 20, 8),
                                    child: OutlinedButton.icon(
                                        onPressed: _showSignOutDialog,
                                        icon: const Icon(Icons.logout_rounded,
                                            size: 20),
                                        label: Text(localizations.signOut),
                                        style: OutlinedButton.styleFrom(
                                            foregroundColor:
                                                const Color(0xFFB42318),
                                            backgroundColor: Colors.white,
                                            minimumSize:
                                                const Size(double.infinity, 52),
                                            side: const BorderSide(
                                                color: Color(0xFFF0D6D3)),
                                            shape: RoundedRectangleBorder(
                                                borderRadius:
                                                    BorderRadius.circular(
                                                        14))))),
                                const SizedBox(height: 20),
                              ],
                            ),
                          )),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildPageHeading() => ColoredBox(
        color: _headerBackground,
        child: Padding(
          padding: const EdgeInsetsDirectional.fromSTEB(12, 8, 12, 2),
          child: Row(
            children: [
              IconButton(
                tooltip: 'العودة إلى الخريطة',
                onPressed: () => ref.read(selectedTabProvider.notifier).state =
                    DriverTabs.home,
                color: _navy,
                icon: const Icon(Icons.arrow_back_ios_new, size: 18),
              ),
              const Expanded(
                child: Text('الرئيسية',
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      color: _navy,
                      fontSize: 27,
                      fontWeight: FontWeight.w700,
                    )),
              ),
              IconButton(
                tooltip: 'تحديث الحساب',
                onPressed: _isLoading ? null : _loadDriverProfile,
                color: _navy,
                icon: const Icon(Icons.refresh_rounded),
              ),
            ],
          ),
        ),
      );

  static const _headerBackground = Color(0xFFF0F4FA);
  static const _divider = Color(0xFFE3EAF3);
  static const _navy = Color(0xFF00296B);
  static const _muted = Color(0xFF667085);

  bool _uploadingProfilePhoto = false;

  Future<void> _changeProfilePhoto(DriverProfile profile) async {
    if (_uploadingProfilePhoto) return;
    setState(() => _uploadingProfilePhoto = true);
    try {
      final photo = await captureDriverSelfie();
      if (!mounted || photo == null) return;
      final response = await DocumentUploadService().uploadDocumentFromData(
        fileName: photo['name']!,
        contentType: photo['type']!,
        base64Content: photo['content']!,
        documentType: 'profile_selfie',
        phoneNumber: profile.phone,
      );
      if (response['success'] != true) throw StateError('Upload failed');
      if (!mounted) return;
      await _loadDriverProfile(silent: true);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('أُرسلت الصورة للمراجعة.')),
        );
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
              content: Text(
                  'تعذّر رفع الصورة. تحقق من الكاميرا والاتصال ثم حاول مجددًا.')),
        );
      }
    } finally {
      if (mounted) setState(() => _uploadingProfilePhoto = false);
    }
  }

  Widget _buildProfileHeader() {
    final profile = _driverProfile;
    final hasRating = (profile?.customerRatingCount ?? 0) > 0;
    return Container(
        decoration: const BoxDecoration(
          color: _headerBackground,
          border: Border(bottom: BorderSide(color: _divider)),
        ),
        child: Material(
            color: Colors.transparent,
            child: InkWell(
              onTap: () async {
                await Navigator.push(
                    context,
                    MaterialPageRoute(
                        builder: (_) => AccountDetailsScreen(
                              buildAvatar: (profile) =>
                                  _buildProfileAvatar(profile: profile),
                              changePhoto: _changeProfilePhoto,
                            )));
                if (mounted) await _loadDriverProfile(silent: true);
              },
              child: Padding(
                  padding: const EdgeInsets.fromLTRB(24, 10, 24, 16),
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            _buildProfileAvatar(size: 70),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Text(
                                profile?.name.trim().isNotEmpty == true
                                    ? profile!.name
                                    : 'حساب السائق',
                                style: const TextStyle(
                                  fontSize: 25,
                                  fontWeight: FontWeight.w700,
                                  color: _navy,
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        Align(
                          alignment: AlignmentDirectional.centerStart,
                          child: Wrap(
                            crossAxisAlignment: WrapCrossAlignment.center,
                            spacing: 10,
                            runSpacing: 4,
                            children: [
                              if (hasRating)
                                Semantics(
                                  label:
                                      'تقييم الزبائن ${profile!.rating.toStringAsFixed(1)} من 5',
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      const Icon(Icons.star_rounded,
                                          color: Color(0xFFB77900), size: 17),
                                      const SizedBox(width: 4),
                                      Text(profile.rating.toStringAsFixed(1),
                                          textDirection: TextDirection.ltr,
                                          style: const TextStyle(
                                              color: _navy,
                                              fontSize: 15,
                                              fontWeight: FontWeight.w700)),
                                    ],
                                  ),
                                )
                              else
                                const Text('—',
                                    style: TextStyle(color: _muted)),
                              Text(
                                profile == null
                                    ? 'تعذر تحميل بيانات الحساب'
                                    : _getVerificationStatus(),
                                style: const TextStyle(
                                    color: _navy,
                                    fontSize: 12,
                                    fontWeight: FontWeight.w600),
                              ),
                            ],
                          ),
                        ),
                        if (profile != null) ...[
                          const SizedBox(height: 14),
                          OutlinedButton.icon(
                            key: _photoButtonKey,
                            style: OutlinedButton.styleFrom(
                              foregroundColor: _navy,
                              side: const BorderSide(color: _divider),
                            ),
                            onPressed: _uploadingProfilePhoto
                                ? null
                                : () => _changeProfilePhoto(profile),
                            icon: const Icon(Icons.camera_alt_outlined),
                            label: Text(_uploadingProfilePhoto
                                ? 'جارٍ رفع الصورة…'
                                : 'تغيير الصورة الشخصية'),
                          ),
                          if (profile.photoReviewStatus == 'PENDING_REVIEW')
                            const Text('الصورة الجديدة بانتظار المراجعة.'),
                          if (profile.photoReviewStatus == 'REJECTED')
                            const Text(
                                'تحتاج الصورة إلى تصحيح. التقط صورة جديدة.'),
                          if (!profile.hasApprovedProfilePhoto)
                            const Text(
                                'ارفع صورة شخصية واضحة. يلزم اعتمادها لتتمكن من قبول الطلبات.'),
                        ],
                      ])),
            )));
  }

  String _getVerificationStatus() {
    final localizations = AppLocalizations.of(context)!;
    return _driverProfile?.isVerified == true
        ? localizations.verified
        : localizations.pendingVerification;
  }

  Widget _buildProfileAvatar({DriverProfile? profile, double size = 54}) {
    final photo = (profile ?? _driverProfile)?.profilePhoto;
    if (photo == null || photo.isEmpty) return _buildDefaultAvatar(size);
    final image = photo.startsWith('data:')
        ? Image.memory(_getImageBytesFromDataUrl(photo),
            width: size,
            height: size,
            fit: BoxFit.cover,
            errorBuilder: (_, __, ___) => _buildDefaultAvatar(size))
        : Image.network(photo,
            width: size,
            height: size,
            fit: BoxFit.cover,
            errorBuilder: (_, __, ___) => _buildDefaultAvatar(size),
            loadingBuilder: (_, child, progress) =>
                progress == null ? child : _buildDefaultAvatar(size));
    return ClipOval(child: image);
  }

  Widget _buildDefaultAvatar(double size) => Container(
      width: size,
      height: size,
      decoration:
          BoxDecoration(color: const Color(0xFFF0F4FA), shape: BoxShape.circle),
      child:
          Icon(Icons.person_outline_rounded, size: size * .55, color: _navy));

  Uint8List _getImageBytesFromDataUrl(String dataUrl) {
    try {
      return base64Decode(dataUrl.split(',').last);
    } catch (_) {
      return Uint8List(0);
    }
  }

  Widget _buildSection({required String title, required List<Widget> items}) =>
      Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(24, 22, 24, 6),
            child: Text(title,
                style: const TextStyle(
                    fontSize: 13, fontWeight: FontWeight.w700, color: _muted)),
          ),
          for (var i = 0; i < items.length; i++) ...[
            if (i > 0)
              const Divider(
                  height: 1, indent: 24, endIndent: 24, color: _divider),
            items[i],
          ],
          const Divider(height: 1, indent: 24, endIndent: 24, color: _divider),
        ],
      );

  Widget _buildMenuItem(
          {required IconData icon,
          required String title,
          String? subtitle,
          Widget? trailing,
          Color? iconColor,
          VoidCallback? onTap}) =>
      Material(
        color: Colors.white,
        child: InkWell(
          onTap: onTap,
          child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 12),
              child: Row(children: [
                Container(
                    width: 36,
                    height: 36,
                    decoration: BoxDecoration(
                        color: const Color(0xFFF0F4FA),
                        borderRadius: BorderRadius.circular(11)),
                    child: Icon(icon, size: 20, color: _navy)),
                const SizedBox(width: 12),
                Expanded(
                    child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                      Text(title,
                          style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                              color: const Color(0xFF182230))),
                      if (subtitle != null) ...[
                        const SizedBox(height: 4),
                        Text(subtitle,
                            style: const TextStyle(
                                fontSize: 12, height: 1.5, color: _muted))
                      ],
                    ])),
                const SizedBox(width: 8),
                if (trailing != null)
                  trailing
                else if (onTap != null)
                  const Icon(Icons.chevron_left_rounded,
                      textDirection: TextDirection.ltr,
                      size: 18,
                      color: Color(0xFF98A2B3)),
              ])),
        ),
      );

  void _showAboutDialog() {
    final about = ApplicationLegalService.instance.load(refresh: true);
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (context) => Directionality(
        textDirection: TextDirection.rtl,
        child: FractionallySizedBox(
          heightFactor: .72,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(24, 4, 24, 24),
            children: [
              Text('حول التطبيق',
                  style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 28),
              Center(
                child: Image.asset(
                  'assets/images/wizz-wordmark-blue.png',
                  width: 136,
                  semanticLabel: 'ويز',
                ),
              ),
              const SizedBox(height: 12),
              const Text(
                'شركة الانطلاق الخاطف',
                textAlign: TextAlign.center,
                style: TextStyle(fontWeight: FontWeight.bold, fontSize: 18),
              ),
              const SizedBox(height: 24),
              FutureBuilder(
                future: about,
                builder: (context, snapshot) {
                  if (snapshot.connectionState != ConnectionState.done) {
                    return const Center(child: CircularProgressIndicator());
                  }
                  final sections =
                      snapshot.data?.document('USAGE')['sections'] as List?;
                  final descriptions = sections
                      ?.where((section) => section['heading'] == 'حول التطبيق')
                      .map((section) => section['body'] as String);
                  return Text(
                    descriptions?.firstOrNull ??
                        'تطبيق ويز للسائق لمتابعة الرحلات والأرباح والمحفظة والوصول إلى الدعم.',
                    style: const TextStyle(height: 1.7),
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showSignOutDialog() {
    final localizations = AppLocalizations.of(context)!;
    showDialog(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(localizations.signOut),
        content: Text(
          localizations.signOutConfirmation,
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: Text(localizations.cancel),
          ),
          TextButton(
            onPressed: () async {
              Navigator.pop(context);
              await _signOut();
            },
            child: Text(
              localizations.signOut,
              style: const TextStyle(color: HadhirColors.darkGray),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _signOut() async {
    try {
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (context) => const Center(
          child: CircularProgressIndicator(
            valueColor: AlwaysStoppedAnimation<Color>(AppColors.primary),
          ),
        ),
      );

      // Enhanced logout using CognitoAuthService
      try {
        debugPrint('🚪 Starting enhanced logout process...');

        // Use auth service for proper logout
        final authService = ref.read(authServiceProvider);
        await authService.logout();

        debugPrint('✅ Auth service logout completed successfully');

        // Small delay to ensure cleanup is complete
        await Future.delayed(const Duration(milliseconds: 500));
      } catch (e) {
        debugPrint('⚠️ Error during logout cleanup: $e');
        // Continue with navigation even if cleanup fails
      }

      if (mounted) Navigator.pop(context); // Close loading dialog

      // Navigate to login screen using go_router
      if (mounted) {
        context.go('/login');
        debugPrint('🔄 Navigated to /login after logout');
      }
    } catch (e) {
      if (mounted) Navigator.pop(context); // Close loading dialog
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('خطأ في تسجيل الخروج: ${e.toString()}'),
            backgroundColor: AppColors.error,
          ),
        );
      }
    }
  }
}
