import 'dart:convert';
import 'package:file_picker/file_picker.dart';
import 'package:image_picker/image_picker.dart';
import '../../../services/document_upload_service.dart';
import 'registration_details_widgets.dart';
import 'package:flutter/material.dart';
import '../../../models/driver_profile.dart';
import '../../../services/driver_service.dart';
import 'delete_account_screen.dart';
import 'driver_performance_screen.dart';
import 'live_chat_screen.dart';

class AccountDetailsScreen extends StatefulWidget {
  final Future<DriverProfile?> Function()? loadProfile;
  final Widget Function(DriverProfile)? buildAvatar;
  final Future<void> Function(DriverProfile)? changePhoto;
  const AccountDetailsScreen({
    super.key,
    this.loadProfile,
    this.buildAvatar,
    this.changePhoto,
  });
  @override
  State<AccountDetailsScreen> createState() => _AccountDetailsScreenState();
}

class _AccountDetailsScreenState extends State<AccountDetailsScreen> {
  static const navy = Color(0xFF00296B);
  DriverProfile? _profile;
  bool _loading = true;
  bool _changingPhoto = false;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    DriverProfile? result;
    try {
      result = await (widget.loadProfile?.call() ??
          DriverService.getDriverProfile());
    } catch (_) {/* Show retry below. */}
    if (!mounted) return;
    setState(() {
      _profile = result;
      _loading = false;
    });
  }

  Future<void> _changePhoto() async {
    setState(() => _changingPhoto = true);
    try {
      await widget.changePhoto!(_profile!);
      if (mounted) await _load();
    } finally {
      if (mounted) setState(() => _changingPhoto = false);
    }
  }

  Future<void> _openNameChange() async {
    final profile = _profile!;
    final submitted = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _NameChangeForm(profile: profile),
    );
    if (mounted && submitted == true) await _load();
  }

  String _value(String? value) {
    final text = value?.trim() ?? '';
    return text.isEmpty ||
            ['pending', 'null', 'undefined', 'n/a'].contains(text.toLowerCase())
        ? 'غير مسجل'
        : text;
  }

  String _status(String? value) => switch (value?.toUpperCase()) {
        'APPROVED' || 'VERIFIED' => 'معتمد',
        'ACTIVE' => 'اكتمل الملف · بانتظار اعتماد الإدارة',
        'SUSPENDED' || 'BLOCKED' => 'موقوف',
        'REJECTED' => 'غير معتمد',
        'PENDING' || 'PENDING_PROFILE' || 'PENDING_REVIEW' => 'قيد المراجعة',
        _ => 'غير محدد',
      };
  Widget _section(String title, List<Widget> children) => Container(
        margin: const EdgeInsets.only(bottom: 16),
        padding: const EdgeInsets.all(20),
        decoration: BoxDecoration(
            color: Colors.white, borderRadius: BorderRadius.circular(20)),
        child:
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(title,
              style: const TextStyle(
                  fontSize: 18, fontWeight: FontWeight.bold, color: navy)),
          const SizedBox(height: 16),
          ...children,
        ]),
      );
  Widget _field(String label, String? value, IconData icon,
          {bool ltr = false}) =>
      Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(icon, color: navy, size: 21),
          const SizedBox(width: 12),
          Expanded(
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                Text(label,
                    style: const TextStyle(
                        fontSize: 13, color: Color(0xFF667085))),
                const SizedBox(height: 5),
                Text(_value(value),
                    textDirection: ltr ? TextDirection.ltr : TextDirection.rtl,
                    style: const TextStyle(
                        fontSize: 16, color: Color(0xFF182230))),
              ])),
        ]),
      );
  @override
  Widget build(BuildContext context) => Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: const Color(0xFFF4F6FA),
        appBar: AppBar(
            title: const Text('الملف الشخصي'),
            backgroundColor: Colors.white,
            foregroundColor: navy),
        body: _loading
            ? const Center(child: CircularProgressIndicator())
            : _profile == null
                ? Center(
                    child: Column(mainAxisSize: MainAxisSize.min, children: [
                    const Text('تعذر تحميل الملف الشخصي'),
                    TextButton(
                        onPressed: _load, child: const Text('إعادة المحاولة'))
                  ]))
                : RefreshIndicator(
                    onRefresh: _load,
                    child:
                        ListView(padding: const EdgeInsets.all(20), children: [
                      _section('بيانات السائق', [
                        Row(children: [
                          if (widget.buildAvatar != null)
                            widget.buildAvatar!(_profile!),
                          const SizedBox(width: 12),
                          Expanded(child: Text(_value(_profile!.name))),
                        ]),
                        if (widget.changePhoto != null)
                          OutlinedButton.icon(
                            onPressed: _changingPhoto ? null : _changePhoto,
                            icon: const Icon(Icons.camera_alt_outlined),
                            label: Text(_changingPhoto
                                ? 'جارٍ رفع الصورة…'
                                : 'تغيير الصورة الشخصية'),
                          ),
                        if (_profile!.photoReviewStatus == 'PENDING_REVIEW')
                          const Text('الصورة الجديدة بانتظار المراجعة.'),
                        if (_profile!.photoReviewStatus == 'REJECTED')
                          const Text(
                              'تحتاج الصورة إلى تصحيح. التقط صورة جديدة.'),
                        if (!_profile!.hasApprovedProfilePhoto)
                          const Text('يلزم اعتماد صورة شخصية لقبول الطلبات.'),
                        const SizedBox(height: 12),
                        const Text('تقييم الزبائن · كامل السجل',
                            style: TextStyle(
                                fontSize: 13, color: Color(0xFF667085))),
                        const SizedBox(height: 8),
                        if (_profile!.customerRatingCount > 0) ...[
                          Wrap(
                              spacing: 10,
                              runSpacing: 8,
                              crossAxisAlignment: WrapCrossAlignment.center,
                              children: [
                                Container(
                                    padding: const EdgeInsets.symmetric(
                                        horizontal: 0, vertical: 4),
                                    child: Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          const Icon(Icons.star_rounded,
                                              color: Color(0xFFB77900),
                                              size: 19),
                                          const SizedBox(width: 6),
                                          Text(
                                              _profile!.rating
                                                  .toStringAsFixed(1),
                                              textDirection: TextDirection.ltr,
                                              style: const TextStyle(
                                                  fontSize: 17,
                                                  fontWeight: FontWeight.w700,
                                                  color: navy)),
                                          const SizedBox(width: 5),
                                          const Text('/ 5',
                                              textDirection: TextDirection.ltr,
                                              style: TextStyle(
                                                  color: Color(0xFF667085))),
                                        ])),
                                Text(
                                    'عدد التقييمات: ${_profile!.customerRatingCount}',
                                    style: const TextStyle(
                                        fontSize: 14,
                                        color: Color(0xFF667085))),
                              ]),
                        ] else
                          const Text('—',
                              semanticsLabel:
                                  'لا توجد تقييمات زبائن موثقة بعد'),
                        ListTile(
                            contentPadding: EdgeInsets.zero,
                            title: const Text('أدائي وتفاصيل التقييم'),
                            trailing:
                                const Icon(Icons.chevron_left, color: navy),
                            onTap: () => Navigator.of(context).push(
                                MaterialPageRoute<void>(
                                    builder: (_) =>
                                        const DriverPerformanceScreen()))),
                      ]),
                      _section('المعلومات الشخصية', [
                        if (_profile!.profileSchemaVersion != 2)
                          _field('المدينة', _profile!.city,
                              Icons.location_city_outlined),
                        _field(
                            'رقم الهاتف', _profile!.phone, Icons.phone_outlined,
                            ltr: true),
                        _field('البريد الإلكتروني', _profile!.email,
                            Icons.email_outlined,
                            ltr: true),
                        if (_profile!.createdAt != null)
                          _field(
                              'تاريخ الانضمام',
                              '${_profile!.createdAt!.day}/${_profile!.createdAt!.month}/${_profile!.createdAt!.year}',
                              Icons.calendar_month_outlined),
                        if (_profile!.nameChangeStatus == 'PENDING_REVIEW')
                          const Text('طلب تغيير الاسم قيد مراجعة الإدارة.')
                        else if (_profile!.nameChangeStatus == 'REJECTED')
                          const Text(
                              'لم يُعتمد طلب تغيير الاسم. يمكنك إرسال طلب جديد.'),
                        if (_profile!.canRequestNameChange &&
                            _profile!.nameChangeStatus != 'PENDING_REVIEW')
                          OutlinedButton(
                            onPressed: _openNameChange,
                            child: const Text('طلب تغيير الاسم'),
                          ),
                        const Text(
                          'تغيير البيانات المعتمدة يتطلب مراجعة الإدارة. '
                          'تواصل مع الدعم لمعرفة الإثبات المطلوب.',
                        ),
                      ]),
                      RegistrationAreaCard(
                        profile: _profile!,
                        onContactSupport: () => Navigator.of(context).push(
                          MaterialPageRoute<void>(
                            builder: (_) => const LiveChatScreen(),
                          ),
                        ),
                      ),
                      RegistrationDocumentsCard(profile: _profile!),
                      _section('الحساب', [
                        _field('حالة الحساب', _status(_profile!.status),
                            Icons.account_circle_outlined),
                      ]),
                      _section('إدارة الحساب', [
                        ListTile(
                            contentPadding: EdgeInsets.zero,
                            leading: const Icon(Icons.delete_outline,
                                color: Colors.red),
                            title: const Text('طلب حذف الحساب'),
                            trailing: const Icon(Icons.chevron_left),
                            onTap: () => Navigator.of(context).push(
                                MaterialPageRoute<void>(
                                    builder: (_) =>
                                        const DeleteAccountScreen()))),
                      ]),
                    ])),
      ));
}

class _NameChangeForm extends StatefulWidget {
  const _NameChangeForm({required this.profile});
  final DriverProfile profile;

  @override
  State<_NameChangeForm> createState() => _NameChangeFormState();
}

class _NameChangeFormState extends State<_NameChangeForm> {
  final _name = TextEditingController();
  PlatformFile? _evidence;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _pickEvidence({required bool fromPhotos}) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final PlatformFile file;
      if (fromPhotos) {
        final image = await ImagePicker().pickImage(
          source: ImageSource.gallery,
          imageQuality: 90,
          maxWidth: 2400,
        );
        if (image == null) return;
        final size = await image.length();
        file = PlatformFile(
            name: image.name,
            size: size,
            bytes: size <= 4 * 1024 * 1024 ? await image.readAsBytes() : null);
      } else {
        final result = await FilePicker.platform.pickFiles(
          type: FileType.custom,
          allowedExtensions: ['jpg', 'jpeg', 'png', 'pdf'],
          withData: true,
        );
        if (result == null) return;
        file = result.files.single;
      }
      if (!mounted) return;
      setState(() {
        if (file.bytes == null ||
            file.size > 4 * 1024 * 1024 ||
            !['jpg', 'jpeg', 'png', 'pdf']
                .contains(file.extension?.toLowerCase())) {
          _error = 'اختر صورة JPG أو PNG أو ملف PDF لا يتجاوز ٤ ميغابايت.';
        } else {
          _evidence = file;
        }
      });
    } catch (_) {
      if (mounted)
        setState(() => _error = fromPhotos
            ? 'تعذر فتح ألبوم الصور. أعد المحاولة.'
            : 'تعذر فتح الملفات. أعد المحاولة.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _submit() async {
    final name = _name.text.trim();
    final evidence = _evidence;
    if (_busy) return;
    if (name.isEmpty ||
        name == widget.profile.name.trim() ||
        evidence == null) {
      setState(() => _error = 'أدخل الاسم الجديد وأرفق البطاقة الوطنية.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    final mime = switch (evidence.extension?.toLowerCase()) {
      'png' => 'image/png',
      'pdf' => 'application/pdf',
      _ => 'image/jpeg',
    };
    final result = await DocumentUploadService().uploadDocumentFromData(
      fileName: evidence.name,
      contentType: mime,
      base64Content: base64Encode(evidence.bytes!),
      documentType: 'name_change_evidence',
      phoneNumber: widget.profile.phone,
      proposedName: name,
    );
    if (!mounted) return;
    setState(() => _busy = false);
    if (result['success'] == true) {
      Navigator.pop(context, true);
    } else {
      setState(() => _error =
          'تعذر تأكيد إرسال الطلب. راجع حالته في ملفك قبل إعادة المحاولة.');
    }
  }

  @override
  Widget build(BuildContext context) => Directionality(
        textDirection: TextDirection.rtl,
        child: SingleChildScrollView(
          padding: EdgeInsets.fromLTRB(
              24, 24, 24, 24 + MediaQuery.viewInsetsOf(context).bottom),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text('طلب تغيير الاسم',
                  style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 8),
              const Text(
                  'أرفق البطاقة الوطنية. يبقى الاسم الحالي ظاهرًا حتى تعتمد الإدارة الطلب.'),
              const SizedBox(height: 16),
              TextField(
                  controller: _name,
                  enabled: !_busy,
                  maxLength: 100,
                  decoration: const InputDecoration(
                      labelText: 'الاسم كما يظهر في البطاقة الوطنية')),
              OutlinedButton.icon(
                onPressed: _busy ? null : () => _pickEvidence(fromPhotos: true),
                icon: const Icon(Icons.photo_library_outlined),
                label: const Text('اختيار من الصور'),
              ),
              OutlinedButton.icon(
                onPressed:
                    _busy ? null : () => _pickEvidence(fromPhotos: false),
                icon: const Icon(Icons.attach_file),
                label: const Text('اختيار ملف'),
              ),
              if (_evidence != null) const Text('تم إرفاق البطاقة الوطنية.'),
              if (_error != null)
                Text(_error!,
                    style:
                        TextStyle(color: Theme.of(context).colorScheme.error)),
              FilledButton(
                onPressed: _busy ? null : _submit,
                child: Text(_busy ? 'يرجى الانتظار…' : 'إرسال للمراجعة'),
              ),
            ],
          ),
        ),
      );
}
