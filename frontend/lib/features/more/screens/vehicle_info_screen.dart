import '../../../services/driver_selfie_capture.dart';
import '../../../config/environment.dart';
import '../../../services/driver_search_api_service.dart';
import 'package:flutter/material.dart';
import 'package:uuid/uuid.dart';
import '../../../services/driver_vehicle_service.dart';
import '../../../services/document_upload_service.dart';
import '../../../widgets/file_upload_widget.dart';
import 'registration_details_widgets.dart';

const _navy = Color(0xFF00296B);
const _gold = Color(0xFFFDC500);

class VehicleInfoScreen extends StatefulWidget {
  const VehicleInfoScreen(
      {super.key,
      this.loadVehicles,
      this.perform,
      this.stopSearching,
      this.onBack});
  final VoidCallback? onBack;
  final Future<Map<String, dynamic>> Function()? loadVehicles;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic>)? perform;
  final Future<Map<String, dynamic>> Function()? stopSearching;
  @override
  State<VehicleInfoScreen> createState() => _VehicleInfoScreenState();
}

class _VehicleInfoScreenState extends State<VehicleInfoScreen> {
  Map<String, dynamic>? _data;
  bool _loading = true, _busy = false;
  String? _error;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      var data =
          await (widget.loadVehicles?.call() ?? DriverVehicleService.request());
      final vehicles = (data['vehicles'] as List? ?? [])
          .where((v) => v['removedAt'] == null)
          .toList();
      if (data['activeId'] == null &&
          vehicles.length == 1 &&
          vehicles.single['effectiveStatus'] == 'APPROVED') {
        // Backfill an already reviewed sole vehicle through the versioned API.
        // The server independently checks the count and never changes a selection.
        try {
          final body = {
            'action': 'SELECT_DEFAULT',
            'expectedVersion': data['version']
          };
          data = await (widget.perform?.call(body) ??
              DriverVehicleService.request(body));
        } catch (_) {
          data = await (widget.loadVehicles?.call() ??
              DriverVehicleService.request());
        }
      }
      if (mounted) setState(() => _data = data);
    } catch (_) {
      if (mounted) setState(() => _error = 'تعذر تحميل مركباتك. حاول مجددًا.');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _notice(String text) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  Future<void> _perform(String action,
      {Map<String, dynamic>? vehicle, String? vehicleId}) async {
    if (_busy || _data == null) return;
    setState(() => _busy = true);
    try {
      final body = {
        'action': action,
        'expectedVersion': _data!['version'],
        if (vehicle != null) 'vehicle': vehicle,
        if (vehicleId != null) 'vehicleId': vehicleId
      };
      final data = await (widget.perform?.call(body) ??
          DriverVehicleService.request(body));
      if (!mounted) return;
      setState(() => _data = data);
      _notice(action == 'SELECT'
          ? 'تم اختيار المركبة للعمل.'
          : action == 'REMOVE'
              ? 'أُزيلت المركبة من الاستخدام وحُفظ سجلها.'
              : 'أُرسلت البيانات للمراجعة.');
    } catch (e) {
      if (mounted)
        _notice(e is StateError
            ? e.message.toString()
            : 'تعذر إكمال العملية. حاول مجددًا.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _stopForVehicleChange() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final result = await (widget.stopSearching?.call() ??
          DriverSearchApiService.stopSearching());
      if (!mounted) return;
      _notice(result['success'] == true
          ? 'تم إيقاف استقبال الطلبات. يمكنك اختيار مركبة معتمدة الآن.'
          : result['message']?.toString() ??
              'تعذر الإيقاف. أكمل الطلب الجاري ثم حاول مجددًا.');
    } catch (_) {
      if (mounted) _notice('تعذر إيقاف استقبال الطلبات. حاول مجددًا.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String _status(String? s) => switch (s) {
        'APPROVED' => 'معتمدة',
        'REJECTED' => 'تحتاج إلى تصحيح',
        'EXPIRED' => 'منتهية الصلاحية',
        'REMOVED' => 'مؤرشفة',
        _ => 'قيد المراجعة',
      };
  Future<void> _edit([Map<String, dynamic>? vehicle]) async {
    if (_busy) return;
    final result = await Navigator.of(context).push<Map<String, dynamic>>(
        MaterialPageRoute(builder: (_) => _VehicleEditor(vehicle: vehicle)));
    if (result != null && mounted)
      await _perform(vehicle == null ? 'ADD' : 'UPDATE', vehicle: result);
  }

  Future<void> _remove(Map<String, dynamic> vehicle) async {
    final yes = await showModalBottomSheet<bool>(
        context: context,
        builder: (context) => SafeArea(
            child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  const Text('إزالة المركبة',
                      style: TextStyle(
                          fontSize: 20,
                          color: _navy,
                          fontWeight: FontWeight.w600)),
                  const SizedBox(height: 12),
                  const Text(
                      'ستتوقف هذه المركبة عن استقبال الطلبات، ويُحفظ سجل الرحلات السابقة. إذا كانت مركبتك الوحيدة، ستحتاج إلى اعتماد مركبة أخرى قبل العودة للعمل.',
                      textAlign: TextAlign.center),
                  const SizedBox(height: 20),
                  Row(children: [
                    Expanded(
                        child: OutlinedButton(
                            style: OutlinedButton.styleFrom(
                                foregroundColor: _navy,
                                side:
                                    const BorderSide(color: Color(0xFFCCD6E6))),
                            onPressed: () => Navigator.pop(context, false),
                            child: const Text('تراجع'))),
                    const SizedBox(width: 12),
                    Expanded(
                        child: FilledButton(
                            style: FilledButton.styleFrom(
                                backgroundColor: _navy,
                                foregroundColor: Colors.white),
                            onPressed: () => Navigator.pop(context, true),
                            child: const Text('إزالة المركبة')))
                  ]),
                ]))));
    if (yes == true && mounted)
      await _perform('REMOVE', vehicleId: vehicle['id']);
  }

  Future<void> _renewDocument(Map<String, dynamic> doc) async {
    final uploaded = await Navigator.of(context).push<bool>(MaterialPageRoute(
        builder: (_) => _PersonalDocumentEditor(kind: doc['kind'])));
    if (uploaded == true && mounted) {
      await _load();
      if (mounted) _notice('رُفعت الوثيقة الجديدة وتحتاج إلى مراجعة الإدارة.');
    }
  }

  Future<void> _captureProfilePhoto() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final photo = await captureDriverSelfie();
      if (!mounted || photo == null) return;
      final result = await DocumentUploadService().uploadDocumentFromData(
        fileName: photo['name']!,
        contentType: photo['type']!,
        base64Content: photo['content']!,
        documentType: 'profile_selfie',
        phoneNumber: '',
      );
      if (result['success'] != true) throw StateError('upload');
      if (!mounted) return;
      await _load();
      if (mounted) _notice('أُرسلت الصورة الشخصية للمراجعة.');
    } catch (_) {
      if (mounted) _notice('تعذّر التقاط الصورة أو رفعها. حاول مجددًا.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _vehicle(Map<String, dynamic> v) {
    final active = v['id'] == _data!['activeId'],
        removed = v['effectiveStatus'] == 'REMOVED';
    final review = v['review'] as Map<String, dynamic>?;
    final renewal = v['pendingRenewal'];
    return RegistrationCard(
        title:
            '${registrationVehicleName(v['type'] ?? '')} · ${v['plateNumber']?.isNotEmpty == true ? v['plateNumber'] : 'اللوحة غير مسجلة'}',
        children: [
          Wrap(spacing: 8, runSpacing: 8, children: [
            Chip(
                label: Text(_status(v['effectiveStatus'])),
                backgroundColor: const Color(0xFFF0F3F8),
                side: BorderSide.none),
            if (active)
              const Chip(
                  label: Text('المختارة للعمل'),
                  backgroundColor: Color(0xFFFFF4C6),
                  side: BorderSide.none),
          ]),
          if ((v['make'] ?? '').toString().isNotEmpty)
            RegistrationField('المركبة', '${v['make']} ${v['model'] ?? ''}',
                Icons.directions_car_outlined),
          RegistrationField('سنوية المركبة', _status(v['effectiveStatus']),
              Icons.description_outlined),
          if (review?['reason'] != null)
            Text(review!['reason'],
                style: const TextStyle(color: Color(0xFF667085), height: 1.6)),
          if (review?['expiresAt'] != null)
            Text(
                'صالحة حتى ${DateTime.parse(review!['expiresAt']).toUtc().add(const Duration(hours: 3)).subtract(const Duration(days: 1)).toIso8601String().substring(0, 10)}',
                style: const TextStyle(color: Color(0xFF667085))),
          if (renewal is Map)
            Text(renewal['status'] == 'REJECTED'
                ? 'السنوية البديلة تحتاج إلى تصحيح. ${renewal['reason'] ?? ''}'
                : 'السنوية البديلة قيد المراجعة'),
          if (!removed)
            Wrap(spacing: 8, runSpacing: 4, children: [
              if (!active && v['effectiveStatus'] == 'APPROVED')
                TextButton(
                    style: TextButton.styleFrom(foregroundColor: _navy),
                    onPressed: _busy
                        ? null
                        : () => _perform('SELECT', vehicleId: v['id']),
                    child: const Text('استخدام للعمل')),
              TextButton(
                  style: TextButton.styleFrom(foregroundColor: _navy),
                  onPressed: _busy ? null : () => _edit(v),
                  child: const Text('تحديث البيانات والسنوية')),
              TextButton(
                  style: TextButton.styleFrom(foregroundColor: _navy),
                  onPressed: _busy ? null : () => _remove(v),
                  child: const Text('إزالة المركبة')),
            ]),
        ]);
  }

  bool _needsDocumentUpdate(Object? status, Object? replacement,
      {bool hasDeadline = false}) {
    final replacementStatus = replacement is Map ? replacement['status'] : null;
    if (replacementStatus == 'PENDING_REVIEW') return false;
    return replacementStatus == 'REJECTED' ||
        hasDeadline ||
        const ['REJECTED', 'EXPIRED', 'MISSING'].contains(status);
  }

  Widget _requiredDocument({
    required String name,
    required String status,
    required String action,
    required VoidCallback onPressed,
    String? reason,
    String? deadline,
  }) {
    const amberInk = Color(0xFF78420A);
    final reviewReason = reason?.trim();
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: const Color(0xFFFFFAEC),
        border: Border.all(color: const Color(0xFFEAD7A5)),
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const DecoratedBox(
                decoration: BoxDecoration(
                  color: Color(0xFFFFEDBA),
                  borderRadius: BorderRadius.all(Radius.circular(10)),
                ),
                child: Padding(
                  padding: EdgeInsets.all(9),
                  child: Icon(Icons.warning_amber_rounded,
                      color: amberInk, size: 22),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(name,
                        style: const TextStyle(
                            color: _navy,
                            fontSize: 17,
                            fontWeight: FontWeight.w700)),
                    Text(status,
                        style: const TextStyle(
                            color: amberInk, fontWeight: FontWeight.w600)),
                  ],
                ),
              ),
            ],
          ),
          if (reviewReason != null && reviewReason.isNotEmpty) ...[
            const SizedBox(height: 10),
            Text('سبب المراجعة: $reviewReason',
                style: const TextStyle(color: Color(0xFF39455A), height: 1.5)),
          ],
          if (deadline != null) ...[
            const SizedBox(height: 6),
            Text('آخر يوم لرفع البديل $deadline',
                style: const TextStyle(
                    color: amberInk, fontWeight: FontWeight.w600)),
          ],
          const SizedBox(height: 14),
          FilledButton.icon(
            style: FilledButton.styleFrom(
              backgroundColor: _navy,
              foregroundColor: Colors.white,
              minimumSize: const Size(0, 48),
              shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12)),
            ),
            onPressed: _busy ? null : onPressed,
            icon: const Icon(Icons.upload_outlined, size: 20),
            label: Text(action),
          ),
        ],
      ),
    );
  }

  Widget _requiredRegistration(Map<String, dynamic> vehicle) {
    final replacement = vehicle['pendingRenewal'] as Map?;
    final review = vehicle['review'] as Map?;
    final rejectedReplacement = replacement?['status'] == 'REJECTED';
    return _requiredDocument(
      name: 'سنوية المركبة · ${vehicle['plateNumber'] ?? 'اللوحة غير مسجلة'}',
      status: rejectedReplacement
          ? 'النسخة البديلة تحتاج إلى تصحيح'
          : _status(vehicle['effectiveStatus']),
      reason:
          (rejectedReplacement ? replacement : review)?['reason']?.toString(),
      action: 'رفع سنوية المركبة',
      onPressed: () => _edit(vehicle),
    );
  }

  Widget _personalDocument(Map<String, dynamic> doc, {bool highlight = false}) {
    final review = doc['review'];
    final reason = review is Map ? review['reason']?.toString().trim() : null;
    String? lastValidDay(Object? value) =>
        DateTime.tryParse(value?.toString() ?? '')
            ?.toUtc()
            .add(const Duration(hours: 3))
            .subtract(const Duration(microseconds: 1))
            .toIso8601String()
            .substring(0, 10);
    final lastDay = review is Map ? lastValidDay(review['expiresAt']) : null;
    final deadline =
        review is Map ? lastValidDay(review['renewalDeadline']) : null;
    final replacement = doc['replacement'];
    final name = doc['kind'] == 'nationalId'
        ? 'البطاقة الوطنية'
        : 'إجازة السوق / رخصة القيادة';
    if (highlight) {
      final rejectedReplacement =
          replacement is Map && replacement['status'] == 'REJECTED';
      return _requiredDocument(
        name: name,
        status: rejectedReplacement
            ? 'النسخة البديلة تحتاج إلى تصحيح'
            : doc['status'] == 'APPROVED'
                ? 'طلبت الإدارة تحديث الوثيقة'
                : doc['uploaded'] != true
                    ? 'لم تُرفع الوثيقة'
                    : _status(doc['status']),
        reason:
            rejectedReplacement ? replacement['reason']?.toString() : reason,
        deadline: deadline,
        action: doc['kind'] == 'nationalId'
            ? 'رفع البطاقة الوطنية'
            : 'رفع إجازة السوق',
        onPressed: () => _renewDocument(doc),
      );
    }
    return ListTile(
      contentPadding: EdgeInsets.zero,
      title: Text(name),
      subtitle: Text([
        doc['uploaded'] == true ? _status(doc['status']) : 'لم تُرفع الوثيقة',
        if (lastDay != null) 'آخر يوم للصلاحية $lastDay',
        if (deadline != null) 'آخر يوم لرفع البديل $deadline',
        if (deadline != null && reason?.isNotEmpty == true) reason!,
        if (replacement is Map && replacement['status'] == 'PENDING_REVIEW')
          'الوثيقة البديلة قيد المراجعة',
        if (replacement is Map && replacement['status'] == 'REJECTED')
          'الوثيقة البديلة تحتاج إلى تصحيح. ${replacement['reason'] ?? ''}',
        if (deadline == null &&
            ['REJECTED', 'MISSING'].contains(doc['status']) &&
            reason?.isNotEmpty == true)
          reason!,
      ].join('\n')),
      trailing: TextButton(
        onPressed: _busy ? null : () => _renewDocument(doc),
        child: const Text('تحديث'),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final allDocuments =
        (_data?['documents'] as List? ?? []).cast<Map<String, dynamic>>();
    final photos = allDocuments.where((doc) => doc['kind'] == 'profilePhoto');
    final photo = photos.isEmpty ? null : photos.first;
    final photoNeedsAction = photo != null &&
        _needsDocumentUpdate(photo['status'], photo['replacement']);
    final documents = allDocuments.where(
        (doc) => const ['drivingLicense', 'nationalId'].contains(doc['kind']));
    final requiredDocuments = documents.where((doc) {
      final review = doc['review'];
      return _needsDocumentUpdate(doc['status'], doc['replacement'],
          hasDeadline: review is Map && review['renewalDeadline'] != null);
    }).toList();
    final requiredRegistrations = (_data?['vehicles'] as List? ?? [])
        .cast<Map<String, dynamic>>()
        .where((vehicle) =>
            vehicle['effectiveStatus'] != 'REMOVED' &&
            vehicle['removedAt'] == null &&
            _needsDocumentUpdate(
                vehicle['effectiveStatus'], vehicle['pendingRenewal']))
        .toList();
    return Directionality(
        textDirection: TextDirection.rtl,
        child: Scaffold(
          backgroundColor: const Color(0xFFF4F6FA),
          appBar: AppBar(
              backgroundColor: Colors.white,
              surfaceTintColor: Colors.transparent,
              scrolledUnderElevation: 0,
              title: const Text('مركباتي'),
              leading: widget.onBack == null
                  ? null
                  : BackButton(onPressed: widget.onBack),
              foregroundColor: _navy),
          body: _loading
              ? const Center(child: CircularProgressIndicator())
              : _error != null
                  ? Center(
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                      Text(_error!),
                      TextButton(
                          style: TextButton.styleFrom(foregroundColor: _navy),
                          onPressed: _load,
                          child: const Text('إعادة المحاولة')),
                    ]))
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView(
                          padding: const EdgeInsets.all(20),
                          physics: const AlwaysScrollableScrollPhysics(),
                          children: [
                            if (_busy)
                              const LinearProgressIndicator(color: _navy),
                            if (requiredDocuments.isNotEmpty ||
                                requiredRegistrations.isNotEmpty ||
                                photoNeedsAction)
                              const Padding(
                                padding: EdgeInsets.only(bottom: 10),
                                child: Text('وثائق تحتاج إلى إجراء',
                                    style: TextStyle(
                                        color: _navy,
                                        fontSize: 18,
                                        fontWeight: FontWeight.w700)),
                              ),
                            for (final doc in requiredDocuments)
                              _personalDocument(doc, highlight: true),
                            if (photoNeedsAction)
                              _requiredDocument(
                                name: 'الصورة الشخصية',
                                status: photo['uploaded'] == true
                                    ? _status(photo['status'])
                                    : 'لم تُرفع الصورة',
                                reason: photo['review']?['reason']?.toString(),
                                action: 'التقاط صورة شخصية',
                                onPressed: _captureProfilePhoto,
                              ),
                            if (photo?['status'] == 'PENDING_REVIEW')
                              const RegistrationCard(
                                title: 'الصورة الشخصية',
                                children: [
                                  Text('صورتك بانتظار اعتماد الإدارة.')
                                ],
                              ),
                            for (final vehicle in requiredRegistrations)
                              _requiredRegistration(vehicle),
                            RegistrationCard(
                                title: 'المركبة المستخدمة للعمل',
                                children: [
                                  Text(
                                      _data!['eligibility']?['eligible'] == true
                                          ? 'مركبتك ووثائقك معتمدة للعمل.'
                                          : DriverVehicleService.message(
                                              _data!['eligibility']?['code'] ??
                                                  ''),
                                      style: const TextStyle(
                                          color: _navy, height: 1.7)),
                                  const SizedBox(height: 10),
                                  const Text(
                                      'يمكنك إضافة أكثر من مركبة واختيار مركبة معتمدة واحدة للعمل. أوقف استقبال الطلبات وأكمل طلبك الجاري قبل التبديل.',
                                      style: TextStyle(
                                          color: Color(0xFF667085),
                                          height: 1.6)),
                                  const SizedBox(height: 12),
                                  OutlinedButton.icon(
                                    style: OutlinedButton.styleFrom(
                                        foregroundColor: _navy,
                                        side: const BorderSide(
                                            color: Color(0xFFCCD6E6))),
                                    onPressed:
                                        _busy ? null : _stopForVehicleChange,
                                    icon: const Icon(Icons.pause_rounded,
                                        size: 18),
                                    label: const Text(
                                        'إيقاف استقبال الطلبات للتبديل'),
                                  ),
                                ]),
                            SizedBox(
                                height: 48,
                                child: FilledButton.icon(
                                    style: FilledButton.styleFrom(
                                        backgroundColor: _gold,
                                        foregroundColor: _navy),
                                    onPressed: _busy ? null : () => _edit(),
                                    icon: const Icon(Icons.add),
                                    label: const Text('إضافة مركبة'))),
                            const SizedBox(height: 16),
                            for (final v in (_data!['vehicles'] as List)
                                .cast<Map<String, dynamic>>()
                                .where(
                                    (v) => v['effectiveStatus'] != 'REMOVED'))
                              _vehicle(v),
                            if (documents
                                .any((doc) => !requiredDocuments.contains(doc)))
                              RegistrationCard(
                                  title: 'وثائق السائق',
                                  children: [
                                    for (final doc in documents)
                                      if (!requiredDocuments.contains(doc))
                                        _personalDocument(doc),
                                  ]),
                            if ((_data!['vehicles'] as List)
                                .any((v) => v['effectiveStatus'] == 'REMOVED'))
                              ExpansionTile(
                                  title: const Text('المركبات المؤرشفة'),
                                  children: [
                                    for (final v in (_data!['vehicles'] as List)
                                        .cast<Map<String, dynamic>>()
                                        .where((v) =>
                                            v['effectiveStatus'] == 'REMOVED'))
                                      _vehicle(v),
                                  ]),
                          ])),
        ));
  }
}

class _VehicleEditor extends StatefulWidget {
  const _VehicleEditor({this.vehicle});
  final Map<String, dynamic>? vehicle;
  @override
  State<_VehicleEditor> createState() => _VehicleEditorState();
}

class _VehicleEditorState extends State<_VehicleEditor> {
  final _form = GlobalKey<FormState>();
  late final String _id = widget.vehicle?['id'] ?? const Uuid().v4();
  late final _plate =
      TextEditingController(text: widget.vehicle?['plateNumber'] ?? '');
  late final _make = TextEditingController(text: widget.vehicle?['make'] ?? '');
  late final _model =
      TextEditingController(text: widget.vehicle?['model'] ?? '');
  late final _color =
      TextEditingController(text: widget.vehicle?['color'] ?? '');
  late String _type = widget.vehicle?['type'] == 'car' ? 'car' : 'motorcycle';
  Map<String, dynamic>? _file;
  bool _busy = false;
  String? _error;
  @override
  void dispose() {
    _plate.dispose();
    _make.dispose();
    _model.dispose();
    _color.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_busy || !_form.currentState!.validate()) return;
    if (_file == null) {
      setState(() => _error = 'أرفق صورة سنوية المركبة.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final r = await DocumentUploadService().uploadDocumentFromData(
          fileName: _file!['name'],
          contentType: _file!['type'],
          base64Content: _file!['content'],
          documentType: 'registration_paper',
          phoneNumber: '',
          vehicleId: _id,
          managedVehicleDocument: true);
      if (r['success'] != true || r['documentUrl'] is! String)
        throw StateError(r['message'] ?? 'تعذر رفع السنوية');
      if (mounted)
        Navigator.pop(context, <String, dynamic>{
          'id': _id,
          'type': _type,
          'plateNumber': _plate.text.trim(),
          'make': _make.text.trim(),
          'model': _model.text.trim(),
          'color': _color.text.trim(),
          'registrationUrl': r['documentUrl']
        });
    } catch (_) {
      if (mounted) setState(() => _error = 'تعذر رفع الوثيقة. حاول مرة أخرى.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        appBar: AppBar(
            backgroundColor: Colors.white,
            surfaceTintColor: Colors.transparent,
            scrolledUnderElevation: 0,
            title:
                Text(widget.vehicle == null ? 'إضافة مركبة' : 'تحديث المركبة'),
            foregroundColor: _navy),
        body: AbsorbPointer(
            absorbing: _busy,
            child: Form(
                key: _form,
                child: ListView(padding: const EdgeInsets.all(20), children: [
                  const Text(
                      'تحتاج المركبة والسنوية إلى مراجعة الإدارة قبل استخدامها للعمل.',
                      style: TextStyle(color: _navy, height: 1.7)),
                  const SizedBox(height: 20),
                  DropdownButtonFormField<String>(
                      initialValue: _type,
                      decoration:
                          const InputDecoration(labelText: 'نوع المركبة'),
                      items: const [
                        DropdownMenuItem(value: 'car', child: Text('سيارة')),
                        DropdownMenuItem(
                            value: 'motorcycle', child: Text('دراجة نارية'))
                      ],
                      onChanged: (v) => setState(() => _type = v!)),
                  TextFormField(
                      controller: _plate,
                      maxLength: 40,
                      decoration:
                          const InputDecoration(labelText: 'رقم لوحة المركبة'),
                      validator: (s) => s == null || s.trim().isEmpty
                          ? 'أدخل رقم اللوحة'
                          : null),
                  TextFormField(
                      controller: _make,
                      maxLength: 80,
                      decoration: const InputDecoration(
                          labelText: 'الشركة المصنّعة (اختياري)')),
                  TextFormField(
                      controller: _model,
                      maxLength: 80,
                      decoration:
                          const InputDecoration(labelText: 'الطراز (اختياري)')),
                  TextFormField(
                      controller: _color,
                      maxLength: 80,
                      decoration:
                          const InputDecoration(labelText: 'اللون (اختياري)')),
                  const SizedBox(height: 16),
                  FileUploadWidget(
                      label: 'سنوية المركبة',
                      compact: true,
                      isRequired: true,
                      allowedExtensions: const [
                        'jpg',
                        'jpeg',
                        'png',
                        if (!Environment.isProduction) 'heic'
                      ],
                      maxSizeMB: 4,
                      onFileSelected: (f) => setState(() => _file = f),
                      onFileRemoved: () => setState(() => _file = null)),
                  if (_error != null)
                    Padding(
                        padding: const EdgeInsets.symmetric(vertical: 12),
                        child: Text(_error!,
                            style: const TextStyle(color: Colors.red))),
                  const SizedBox(height: 20),
                  FilledButton(
                      style: FilledButton.styleFrom(
                          backgroundColor: _navy,
                          foregroundColor: Colors.white),
                      onPressed: _busy ? null : _save,
                      child: Text(_busy ? 'جارٍ الرفع…' : 'إرسال للمراجعة')),
                ]))),
      ));
}

class _PersonalDocumentEditor extends StatefulWidget {
  const _PersonalDocumentEditor({required this.kind});
  final String kind;
  @override
  State<_PersonalDocumentEditor> createState() =>
      _PersonalDocumentEditorState();
}

class _PersonalDocumentEditorState extends State<_PersonalDocumentEditor> {
  Map<String, dynamic>? _file;
  bool _busy = false;
  String? _error;
  Future<void> _save() async {
    if (_busy || _file == null) return;
    setState(() => _busy = true);
    try {
      final r = await DocumentUploadService().uploadDocumentFromData(
          fileName: _file!['name'],
          contentType: _file!['type'],
          base64Content: _file!['content'],
          documentType:
              widget.kind == 'nationalId' ? 'national_id' : 'driving_license',
          phoneNumber: '',
          managedVehicleDocument: true);
      if (r['success'] != true) throw StateError('upload');
      if (mounted) Navigator.pop(context, true);
    } catch (_) {
      if (mounted) setState(() => _error = 'تعذر رفع الوثيقة. حاول مجددًا.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Directionality(
        textDirection: TextDirection.rtl,
        child: Scaffold(
          backgroundColor: const Color(0xFFF4F6FA),
          appBar: AppBar(
            backgroundColor: Colors.white,
            surfaceTintColor: Colors.transparent,
            scrolledUnderElevation: 0,
            title: const Text('تحديث الوثيقة'),
            foregroundColor: _navy,
          ),
          body: ListView(
            padding: const EdgeInsets.all(20),
            children: [
              RegistrationCard(
                title: widget.kind == 'nationalId'
                    ? 'البطاقة الوطنية'
                    : 'إجازة السوق / رخصة القيادة',
                children: [
                  const Text('أرفق صورة واضحة تظهر فيها بيانات الوثيقة كاملة.',
                      style: TextStyle(height: 1.6, color: Color(0xFF39455A))),
                  const SizedBox(height: 8),
                  AbsorbPointer(
                    absorbing: _busy,
                    child: FileUploadWidget(
                      label: 'صورة الوثيقة',
                      hint: 'الحد الأقصى لحجم الصورة ٤ ميغابايت.',
                      compact: true,
                      allowedExtensions: const [
                        'jpg',
                        'jpeg',
                        'png',
                        if (!Environment.isProduction) 'heic'
                      ],
                      maxSizeMB: 4,
                      onFileSelected: (file) => setState(() {
                        _file = file;
                        _error = null;
                      }),
                      onFileRemoved: () => setState(() {
                        _file = null;
                        _error = null;
                      }),
                    ),
                  ),
                  if (_error != null) ...[
                    const SizedBox(height: 12),
                    Text(_error!,
                        style: const TextStyle(color: Color(0xFF9C251F))),
                  ],
                ],
              ),
            ],
          ),
          bottomNavigationBar: ColoredBox(
            color: Colors.white,
            child: SafeArea(
              top: false,
              minimum: const EdgeInsets.fromLTRB(20, 12, 20, 12),
              child: FilledButton.icon(
                onPressed: _busy || _file == null ? null : _save,
                style: FilledButton.styleFrom(
                  backgroundColor: _navy,
                  foregroundColor: Colors.white,
                  disabledBackgroundColor: const Color(0xFFE9EEF5),
                  disabledForegroundColor: const Color(0xFF53637A),
                  minimumSize: const Size(0, 52),
                  shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(12)),
                ),
                icon: _busy
                    ? const SizedBox.square(
                        dimension: 18,
                        child: CircularProgressIndicator(strokeWidth: 2))
                    : const Icon(Icons.send_outlined, size: 20),
                label: Text(_busy ? 'جارٍ الرفع…' : 'إرسال للمراجعة'),
              ),
            ),
          ),
        ),
      );
}
