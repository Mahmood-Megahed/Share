export const guestReceiveWords = {
  en: {
    qrTransfer: 'Transfer via QR', sendQr: 'Send via QR', receiveQr: 'Receive via QR', startReceiving: 'Start Receiving', stopReceiving: 'Stop Receiving', activeReceive: 'Active Receive Link', copyReceiveLink: 'Copy Link',
    receiveHint: 'Scan on the same Wi-Fi to send files from any browser. Each request needs your approval. Keep LanShare open.',
    receiveReady: 'Ready to receive', receiveWaiting: 'Waiting for host approval', receiveUploading: 'Uploading', receiveCompleted: 'Completed', receiveEnded: 'Declined or expired', receiveFailed: 'Could not update the receive link. Try again.',
    guestBrowser: 'Guest browser', guestApproval: 'Browser upload request', receiveSelect: 'Choose files or drop them here', receiveSubmit: 'Request upload', receiveLanguage: 'Language', receiveEnglish: 'English', receiveArabic: 'Arabic', receiveTitle: 'Send files to LanShare', receivePageHint: 'Files are saved on the host after approval. Keep this page open until completed.',
    receiveAccept: 'Accept', receiveDecline: 'Decline', receiveNoSpace: 'Not enough storage. Free space on the host before accepting.', receiveSendHint: 'Choose one file to share a download link.', receiveChoose: 'Choose file', receiveStopSharing: 'Stop Sharing', receiveLinkError: 'Could not create link', receiveSeconds: 'seconds remaining', receiveFileCount: '{count} files', receiveSelected: '{count} files selected',
  },
  ar: {
    qrTransfer: 'النقل عبر رمز الاستجابة', sendQr: 'إرسال عبر الرمز', receiveQr: 'استلام عبر الرمز', startReceiving: 'بدء الاستلام', stopReceiving: 'إيقاف الاستلام', activeReceive: 'رابط استلام نشط', copyReceiveLink: 'نسخ الرابط',
    receiveHint: 'امسح الرمز على شبكة واي فاي نفسها لإرسال الملفات من أي متصفح. يتطلب كل طلب موافقتك. أبقِ التطبيق مفتوحًا.',
    receiveReady: 'جاهز للاستلام', receiveWaiting: 'بانتظار موافقة المضيف', receiveUploading: 'جارٍ الرفع', receiveCompleted: 'اكتمل', receiveEnded: 'تم الرفض أو انتهت الصلاحية', receiveFailed: 'تعذر تحديث رابط الاستلام. حاول مجددًا.',
    guestBrowser: 'متصفح ضيف', guestApproval: 'طلب رفع من متصفح', receiveSelect: 'اختر الملفات أو اسحبها هنا', receiveSubmit: 'طلب الرفع', receiveLanguage: 'اللغة', receiveEnglish: 'الإنجليزية', receiveArabic: 'العربية', receiveTitle: 'إرسال الملفات إلى التطبيق', receivePageHint: 'تُحفظ الملفات على جهاز المضيف بعد الموافقة. أبقِ هذه الصفحة مفتوحة حتى الاكتمال.',
    receiveAccept: 'قبول', receiveDecline: 'رفض', receiveNoSpace: 'مساحة التخزين غير كافية. أفرغ مساحة على جهاز المضيف قبل القبول.', receiveSendHint: 'اختر ملفًا واحدًا لمشاركة رابط تنزيل.', receiveChoose: 'اختيار ملف', receiveStopSharing: 'إيقاف المشاركة', receiveLinkError: 'تعذر إنشاء الرابط', receiveSeconds: 'ثانية متبقية', receiveFileCount: '{count} ملفات', receiveSelected: 'تم اختيار {count} ملفات',
  },
} as const;
