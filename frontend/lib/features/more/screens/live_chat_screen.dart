import 'dart:async';
import 'package:amplify_flutter/amplify_flutter.dart';
import 'package:image_picker/image_picker.dart';
import '../../../widgets/support_attachment_image.dart';
import 'package:flutter/material.dart';
import '../../../services/authenticated_support_chat.dart';

/// Support only: authenticated driver -> central support staff.
class LiveChatScreen extends StatefulWidget {
  final AuthenticatedSupportChat Function()? createChat;
  const LiveChatScreen({super.key, this.createChat});
  @override
  State<LiveChatScreen> createState() => _LiveChatScreenState();
}

class _LiveChatScreenState extends State<LiveChatScreen>
    with WidgetsBindingObserver {
  late final AuthenticatedSupportChat _chat;
  final _text = TextEditingController();
  bool _restoredDraft = false;
  StreamSubscription<dynamic>? _authEvents;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _chat = widget.createChat?.call() ?? AuthenticatedSupportChat();
    _chat.addListener(_changed);
    _text.addListener(_draftChanged);
    _authEvents = Amplify.Hub.listen(HubChannel.Auth, (event) {
      if (['SIGNED_OUT', 'SESSION_EXPIRED', 'USER_DELETED']
          .contains(event.eventName)) {
        _chat.invalidateIdentity();
        _text.clear();
        if (mounted) Navigator.of(context).pop();
      }
    });
    _chat.connect();
  }

  void _draftChanged() => _chat.setDraft(_text.text);
  Future<void> _image() async {
    try {
      final image = await ImagePicker().pickImage(
          source: ImageSource.gallery,
          maxWidth: 1920,
          maxHeight: 1920,
          imageQuality: 85);
      if (image == null || !mounted) return;
      if (await image.length() > 2 * 1024 * 1024)
        throw StateError('IMAGE_TOO_LARGE');
      final saved = await _chat.sendImage(await image.readAsBytes());
      if (!saved && mounted)
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
            content: Text(
                'لم يتأكد إرسال الصورة. استخدم JPEG أو PNG حتى ٢ ميغابايت، وأعد اختيار الصورة للمحاولة.')));
    } catch (_) {
      if (mounted)
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
            content:
                Text('تعذر إرسال الصورة؛ تحقق من نوعها وحجمها والاتصال.')));
    }
  }

  void _changed() {
    if (!_restoredDraft && _chat.connected) {
      _restoredDraft = true;
      if (_text.text.isEmpty) _text.text = _chat.draft;
    }
    if (mounted) setState(() {});
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed &&
        !_chat.sending &&
        _chat.status != 'closed') _chat.connect();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _chat.removeListener(_changed);
    _chat.dispose();
    _authEvents?.cancel();
    _text.removeListener(_draftChanged);
    _text.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final value = _text.text;
    final saved = await _chat.send(value);
    if (!mounted) return;
    if (saved) {
      if (_text.text == value) _text.clear();
    } else {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
          content: Text(
              'لم نتأكد من إرسال الرسالة. أعد المحاولة؛ لن تُحفظ مرتين.')));
    }
  }

  String get _status => switch (_chat.status) {
        'connecting' => 'جارٍ الاتصال بالدعم…',
        'connected' => 'متصل بالدعم',
        'closed' => 'أُغلقت المحادثة',
        'disconnected' => 'انقطع الاتصال',
        _ => 'تعذر الاتصال بالدعم',
      };
  static const _navy = Color(0xFF00296B);
  static const _muted = Color(0xFF52647B);
  static const _line = Color(0xFFDEE6F1);
  static const _wash = Color(0xFFF4F6FA);

  @override
  Widget build(BuildContext context) {
    final canSend = _chat.connected && !_chat.sending && !_chat.uploading;
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: _wash,
        appBar: AppBar(
          backgroundColor: Colors.white,
          foregroundColor: _navy,
          surfaceTintColor: Colors.transparent,
          title: const Text('محادثة الدعم',
              style: TextStyle(fontWeight: FontWeight.w700)),
          centerTitle: true,
        ),
        body: SafeArea(
          top: false,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _connectionBar(),
              if (_chat.historyError != null)
                TextButton.icon(
                  onPressed: () => _chat.loadHistory(),
                  icon: const Icon(Icons.refresh_rounded),
                  label: const Text('تعذر تحميل الرسائل · إعادة المحاولة'),
                ),
              if (_chat.nextCursor != null)
                TextButton(
                  onPressed: _chat.historyLoading
                      ? null
                      : () => _chat.loadHistory(older: true),
                  child: const Text('عرض الرسائل الأقدم'),
                ),
              if (_chat.historyLoading) const LinearProgressIndicator(),
              Expanded(
                child: _chat.messages.isEmpty
                    ? _emptyConversation()
                    : ListView.builder(
                        padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
                        itemCount: _chat.messages.length,
                        itemBuilder: (_, index) =>
                            _messageBubble(_chat.messages[index]),
                      ),
              ),
              _composer(canSend),
            ],
          ),
        ),
      ),
    );
  }

  Widget _connectionBar() {
    final connecting = _chat.status == 'connecting';
    final closed = _chat.status == 'closed';
    final statusColor = _chat.connected ? const Color(0xFF226744) : _muted;
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
      decoration: const BoxDecoration(
        color: Colors.white,
        border: Border(bottom: BorderSide(color: _line)),
      ),
      child: Row(
        children: [
          const DecoratedBox(
            decoration: BoxDecoration(
              color: Color(0xFFEAF0F8),
              shape: BoxShape.circle,
            ),
            child: Padding(
              padding: EdgeInsets.all(11),
              child: Icon(Icons.support_agent_rounded, color: _navy, size: 22),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Semantics(
              liveRegion: true,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('فريق دعم ويز',
                      style:
                          TextStyle(color: _navy, fontWeight: FontWeight.w700)),
                  const SizedBox(height: 3),
                  Text(_status,
                      style: TextStyle(color: statusColor, fontSize: 12)),
                ],
              ),
            ),
          ),
          if (connecting)
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 8),
              child: _ChatSpinner(size: 18),
            )
          else if (!_chat.connected)
            TextButton(
              onPressed: () => _chat.connect(newConversation: closed),
              child: Text(closed ? 'محادثة جديدة' : 'إعادة الاتصال'),
            ),
        ],
      ),
    );
  }

  Widget _emptyConversation() {
    if (_chat.historyLoading || _chat.historyError != null) {
      return const SizedBox.shrink();
    }
    final connected = _chat.connected;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 16),
        child: Container(
          width: 320,
          padding: const EdgeInsets.all(20),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(22),
            border: Border.all(color: _line),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.chat_bubble_outline_rounded,
                  color: _navy, size: 28),
              const SizedBox(height: 10),
              Text(
                connected ? 'كيف نساعدك؟' : 'محادثة فريق الدعم',
                textAlign: TextAlign.center,
                style: const TextStyle(
                    color: _navy, fontWeight: FontWeight.w700, fontSize: 17),
              ),
              if (connected) ...[
                const SizedBox(height: 6),
                const Text('اكتب رسالتك أو أرفق صورة توضّح المشكلة.',
                    textAlign: TextAlign.center,
                    style: TextStyle(color: _muted, height: 1.5)),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _messageBubble(Map<String, dynamic> message) {
    final own = message['senderType'] == 'driver';
    final foreground = own ? Colors.white : _navy;
    final attachment = message['attachment'];
    final attachmentId = attachment is Map ? attachment['attachmentId'] : null;
    final text = message['text']?.toString() ?? '';
    return Align(
      alignment: own
          ? AlignmentDirectional.centerStart
          : AlignmentDirectional.centerEnd,
      child: Container(
        constraints:
            BoxConstraints(maxWidth: MediaQuery.sizeOf(context).width * .8),
        margin: const EdgeInsets.only(bottom: 10),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        decoration: BoxDecoration(
          color: own ? _navy : Colors.white,
          border: own ? null : Border.all(color: _line),
          borderRadius: BorderRadiusDirectional.only(
            topStart: const Radius.circular(18),
            topEnd: const Radius.circular(18),
            bottomStart: Radius.circular(own ? 5 : 18),
            bottomEnd: Radius.circular(own ? 18 : 5),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (!own)
              const Padding(
                padding: EdgeInsets.only(bottom: 4),
                child: Text('فريق الدعم',
                    style: TextStyle(
                        fontSize: 12,
                        color: _navy,
                        fontWeight: FontWeight.w700)),
              ),
            if (text.isNotEmpty)
              Text(text,
                  style: TextStyle(
                      color: own ? foreground : const Color(0xFF182230),
                      height: 1.5)),
            if (attachmentId is String)
              SupportAttachmentImage(
                foregroundColor: foreground,
                key: ValueKey('${_chat.sessionId}/$attachmentId'),
                load: () => _chat.loadAttachment(attachmentId),
              ),
          ],
        ),
      ),
    );
  }

  Widget _composer(bool canSend) => Container(
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
        decoration: const BoxDecoration(
          color: Colors.white,
          border: Border(top: BorderSide(color: _line)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            IconButton(
              color: _navy,
              tooltip: 'إرفاق صورة',
              onPressed: canSend ? _image : null,
              icon: _chat.uploading
                  ? const _ChatSpinner(size: 20)
                  : const Icon(Icons.attach_file_rounded),
            ),
            Expanded(
              child: TextField(
                controller: _text,
                enabled: !_chat.sending && !_chat.uploading,
                maxLength: 2000,
                minLines: 1,
                maxLines: 4,
                decoration: InputDecoration(
                  hintText: 'اكتب رسالتك للدعم',
                  hintStyle: const TextStyle(color: _muted),
                  filled: true,
                  fillColor: _wash,
                  contentPadding:
                      const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(22),
                    borderSide: const BorderSide(color: _line),
                  ),
                  counterText: '',
                ),
              ),
            ),
            const SizedBox(width: 8),
            ValueListenableBuilder<TextEditingValue>(
              valueListenable: _text,
              builder: (context, value, child) => IconButton.filled(
                style: IconButton.styleFrom(
                  backgroundColor: _navy,
                  foregroundColor: Colors.white,
                  disabledBackgroundColor: const Color(0xFFE5EBF3),
                  disabledForegroundColor: _muted,
                ),
                onPressed:
                    canSend && value.text.trim().isNotEmpty ? _send : null,
                tooltip: 'إرسال للدعم',
                icon: _chat.sending
                    ? const _ChatSpinner(size: 20)
                    : const Icon(Icons.send_rounded,
                        textDirection: TextDirection.rtl, size: 20),
              ),
            ),
          ],
        ),
      );
}

class _ChatSpinner extends StatelessWidget {
  const _ChatSpinner({required this.size});
  final double size;

  @override
  Widget build(BuildContext context) => SizedBox.square(
        dimension: size,
        child: const CircularProgressIndicator(strokeWidth: 2),
      );
}
