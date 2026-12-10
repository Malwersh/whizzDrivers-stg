import 'dart:convert';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../design_system/app_colors.dart';

class FileUploadWidget extends StatefulWidget {
  final String label;
  final String? hint;
  final String? errorText;
  final Function(Map<String, dynamic>)? onFileSelected;
  final Function()? onFileRemoved;
  final bool isRequired;
  final List<String> allowedExtensions;
  final int maxSizeMB;
  final bool compact;

  const FileUploadWidget({
    super.key,
    required this.label,
    this.hint,
    this.errorText,
    this.onFileSelected,
    this.onFileRemoved,
    this.isRequired = false,
    this.allowedExtensions = const ['pdf', 'jpg', 'jpeg', 'png', 'heic'],
    this.maxSizeMB = 10,
    this.compact = false,
  });

  @override
  State<FileUploadWidget> createState() => _FileUploadWidgetState();
}

class _FileUploadWidgetState extends State<FileUploadWidget> {
  Map<String, dynamic>? _selectedFile;
  bool _isLoading = false;

  Future<void> _pickImage({ImageSource source = ImageSource.gallery}) async {
    try {
      setState(() {
        _isLoading = true;
      });

      final ImagePicker picker = ImagePicker();
      final XFile? image = await picker.pickImage(
        source: source,
        maxWidth: 1920,
        maxHeight: 1080,
        imageQuality: 85,
      );

      if (image != null) {
        await _processFile(image.path, image.name);
      }
    } catch (e) {
      _showError('خطأ في اختيار الصورة: ${e.toString()}');
    } finally {
      setState(() {
        _isLoading = false;
      });
    }
  }

  Future<void> _pickDocument() async {
    try {
      setState(() {
        _isLoading = true;
      });

      FilePickerResult? result = await FilePicker.platform.pickFiles(
        type: FileType.custom,
        allowedExtensions: widget.allowedExtensions,
        allowMultiple: false,
      );

      if (result != null && result.files.isNotEmpty) {
        final file = result.files.first;
        if (file.path != null) {
          await _processFile(file.path!, file.name);
        }
      }
    } catch (e) {
      _showError('خطأ في اختيار الملف: ${e.toString()}');
    } finally {
      setState(() {
        _isLoading = false;
      });
    }
  }

  Future<void> _processFile(String filePath, String fileName) async {
    try {
      final file = File(filePath);

      // Check file size
      final fileSize = await file.length();
      final fileSizeMB = fileSize / (1024 * 1024);

      if (fileSizeMB > widget.maxSizeMB) {
        _showError('حجم الملف يتجاوز ${widget.maxSizeMB} ميجابايت');
        return;
      }

      // Check file extension
      final extension = fileName.split('.').last.toLowerCase();
      if (!widget.allowedExtensions.contains(extension)) {
        _showError(
          'نوع الملف غير مسموح به. الأنواع المسموحة: ${widget.allowedExtensions.join(', ')}',
        );
        return;
      }

      // Read file content
      final bytes = await file.readAsBytes();
      final base64Content = base64Encode(bytes);

      // Determine content type
      String contentType = 'application/octet-stream';
      switch (extension) {
        case 'pdf':
          contentType = 'application/pdf';
          break;
        case 'jpg':
        case 'jpeg':
          contentType = 'image/jpeg';
          break;
        case 'png':
          contentType = 'image/png';
          break;
        case 'heic':
          contentType = 'image/heic';
          break;
      }

      final fileData = {
        'name': fileName,
        'type': contentType,
        'content': base64Content,
        'size': fileSize,
      };

      setState(() {
        _selectedFile = fileData;
      });

      widget.onFileSelected?.call(fileData);
    } catch (e) {
      _showError('خطأ في معالجة الملف: ${e.toString()}');
    }
  }

  void _removeFile() {
    setState(() {
      _selectedFile = null;
    });
    widget.onFileRemoved?.call();
  }

  void _showError(String message) {
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(message), backgroundColor: AppColors.error),
      );
    }
  }

  void _showFilePickerDialog() {
    final extensions = widget.allowedExtensions;
    final acceptsImages =
        extensions.any(const ['jpg', 'jpeg', 'png', 'heic'].contains);
    final acceptsPdf = extensions.contains('pdf');

    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.white,
      showDragHandle: true,
      useSafeArea: true,
      isScrollControlled: true,
      builder: (sheetContext) {
        Widget option(IconData icon, String label, VoidCallback pick) =>
            ListTile(
              shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12)),
              tileColor: const Color(0xFFF1F5FB),
              iconColor: AppColors.secondary,
              textColor: AppColors.secondary,
              leading: Icon(icon),
              trailing: const Icon(Icons.chevron_right),
              title: Text(label,
                  style: const TextStyle(fontWeight: FontWeight.w600)),
              onTap: () {
                Navigator.pop(sheetContext);
                pick();
              },
            );

        return Directionality(
          textDirection: TextDirection.rtl,
          child: SafeArea(
            top: false,
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Text('اختر مصدر المرفق',
                      style: TextStyle(
                          color: AppColors.secondary,
                          fontSize: 20,
                          fontWeight: FontWeight.w700)),
                  const SizedBox(height: 16),
                  if (acceptsImages) ...[
                    option(Icons.camera_alt_outlined, 'التقاط صورة بالكاميرا',
                        () => _pickImage(source: ImageSource.camera)),
                    const SizedBox(height: 8),
                    option(Icons.photo_library_outlined, 'اختيار من معرض الصور',
                        () => _pickImage(source: ImageSource.gallery)),
                    const SizedBox(height: 8),
                  ],
                  option(
                    Icons.folder_open_outlined,
                    acceptsPdf && !acceptsImages
                        ? 'اختيار ملف PDF'
                        : 'اختيار من الملفات',
                    _pickDocument,
                  ),
                  const SizedBox(height: 8),
                  TextButton(
                    style: TextButton.styleFrom(
                        foregroundColor: AppColors.secondary),
                    onPressed: () => Navigator.pop(sheetContext),
                    child: const Text('إلغاء'),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // Label
        Row(
          children: [
            Flexible(
              child: Text(
                widget.label,
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textPrimary,
                ),
              ),
            ),
            if (widget.isRequired)
              const Text(
                ' *',
                style: TextStyle(
                  color: AppColors.error,
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                ),
              ),
          ],
        ),
        const SizedBox(height: 8),

        // File upload area
        Container(
          decoration: BoxDecoration(
            border: Border.all(
              color:
                  widget.errorText != null ? AppColors.error : AppColors.border,
              width: 1,
            ),
            borderRadius: BorderRadius.circular(8),
          ),
          child: _selectedFile == null
              ? _buildUploadButton()
              : _buildSelectedFile(),
        ),

        // Error text
        if (widget.errorText != null) ...[
          const SizedBox(height: 8),
          Text(
            widget.errorText!,
            style: const TextStyle(color: AppColors.error, fontSize: 12),
          ),
        ],

        // Hint text
        if (widget.hint != null) ...[
          const SizedBox(height: 8),
          Text(
            widget.hint!,
            style: const TextStyle(
              color: AppColors.textSecondary,
              fontSize: 12,
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildUploadButton() {
    if (widget.compact) {
      return InkWell(
        onTap: _isLoading ? null : _showFilePickerDialog,
        child: Padding(
            padding: const EdgeInsets.all(16),
            child: Row(children: [
              if (_isLoading)
                const SizedBox(
                    width: 24,
                    height: 24,
                    child: CircularProgressIndicator(strokeWidth: 2))
              else
                const Icon(Icons.add_a_photo_outlined,
                    color: AppColors.secondary),
              const SizedBox(width: 12),
              const Expanded(
                  child: Text('إرفاق صورة أو ملف',
                      style: TextStyle(color: AppColors.secondary))),
              const Icon(Icons.chevron_right),
            ])),
      );
    }
    return InkWell(
      onTap: _isLoading ? null : _showFilePickerDialog,
      child: Container(
        padding: const EdgeInsets.all(20),
        child: Column(
          children: [
            if (_isLoading)
              const CircularProgressIndicator(color: AppColors.primary)
            else ...[
              const Icon(
                Icons.cloud_upload_outlined,
                size: 48,
                color: AppColors.textSecondary,
              ),
              const SizedBox(height: 12),
              const Text(
                'اضغط لرفع الملف',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w500,
                  color: AppColors.textSecondary,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                'الأنواع المسموحة: ${widget.allowedExtensions.join(', ')}',
                style: const TextStyle(
                  fontSize: 12,
                  color: AppColors.textSecondary,
                ),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 4),
              Text(
                'الحد الأقصى: ${widget.maxSizeMB} ميجابايت',
                style: const TextStyle(
                  fontSize: 12,
                  color: AppColors.textSecondary,
                ),
                textAlign: TextAlign.center,
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildSelectedFile() {
    return Container(
      padding: const EdgeInsets.all(16),
      child: Row(
        children: [
          if (widget.compact)
            ClipRRect(
                borderRadius: BorderRadius.circular(6),
                child: Image.memory(
                    base64Decode(_selectedFile!['content'] as String),
                    width: 56,
                    height: 56,
                    fit: BoxFit.cover,
                    errorBuilder: (_, error, stack) =>
                        const Icon(Icons.image_outlined)))
          else
            Icon(
              _getFileIcon(_selectedFile!['name']),
              color: AppColors.primary,
              size: 32,
            ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  _selectedFile!['name'],
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w500,
                    color: AppColors.textPrimary,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 4),
                Text(
                  '${(_selectedFile!['size'] / (1024 * 1024)).toStringAsFixed(2)} ميجابايت',
                  style: const TextStyle(
                    fontSize: 12,
                    color: AppColors.textSecondary,
                  ),
                ),
              ],
            ),
          ),
          IconButton(
            onPressed: _removeFile,
            icon: const Icon(Icons.delete_outline, color: AppColors.error),
            tooltip: 'إزالة الملف',
          ),
        ],
      ),
    );
  }

  IconData _getFileIcon(String fileName) {
    final extension = fileName.split('.').last.toLowerCase();
    switch (extension) {
      case 'pdf':
        return Icons.picture_as_pdf;
      case 'jpg':
      case 'jpeg':
      case 'png':
      case 'heic':
        return Icons.image;
      default:
        return Icons.insert_drive_file;
    }
  }
}
