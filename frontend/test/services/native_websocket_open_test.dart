import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import '../../lib/services/native_websocket_channel.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const methods = MethodChannel('com.whizz.driver/native_websocket');
  const events = MethodChannel('com.whizz.driver/native_websocket_events');
  final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final requests = <String>[];

  setUp(() {
    requests.clear();
    messenger.setMockMethodCallHandler(methods, (call) async {
      requests.add(call.method);
      return true;
    });
    messenger.setMockMethodCallHandler(events, (_) async => null);
  });
  tearDown(() {
    messenger.setMockMethodCallHandler(methods, null);
    messenger.setMockMethodCallHandler(events, null);
  });

  Future<void> emit(String type) => messenger.handlePlatformMessage(
    events.name,
    const StandardMethodCodec().encodeSuccessEnvelope({'type': type}),
    (_) {},
  );

  test('native registration waits until the socket actually opens', () async {
    final socket = NativeWebSocketChannel();
    final started = socket.connect('wss://example.test').then(
      (_) => socket.send('registration'),
    );
    await Future<void>.delayed(Duration.zero);
    await emit('connected');
    expect(requests, ['connect']);
    expect(socket.isConnected, false);
    await emit('opened');
    await started;
    expect(requests, ['connect', 'send']);
    await socket.disconnect();
  });

  test('a socket closed during handshake fails without sending registration', () async {
    final socket = NativeWebSocketChannel();
    final started = socket.connect('wss://example.test').then(
      (_) => socket.send('registration'),
    );
    final failure = expectLater(started, throwsStateError);
    await Future<void>.delayed(Duration.zero);
    await emit('closed');
    await failure;
    expect(requests, ['connect', 'disconnect']);
    expect(socket.isConnected, false);
  });
}
