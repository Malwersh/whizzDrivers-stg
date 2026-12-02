import 'dart:convert';
import 'package:image_picker/image_picker.dart';

Future<Map<String, String>?> captureDriverSelfie() async {
  final photo = await ImagePicker().pickImage(
    source: ImageSource.camera,
    preferredCameraDevice: CameraDevice.front,
    maxWidth: 1200,
    imageQuality: 82,
  );
  if (photo == null) return null;
  final bytes = await photo.readAsBytes();
  if (bytes.length < 8 || bytes.length > 2 * 1024 * 1024) {
    throw const FormatException('Invalid photo size');
  }
  final jpeg = bytes[0] == 255 && bytes[1] == 216 && bytes[2] == 255;
  final png = bytes[0] == 137 && bytes[1] == 80 && bytes[2] == 78;
  if (!jpeg && !png) throw const FormatException('Invalid photo format');
  return {
    'name': jpeg ? 'selfie.jpg' : 'selfie.png',
    'type': jpeg ? 'image/jpeg' : 'image/png',
    'content': base64Encode(bytes),
  };
}
