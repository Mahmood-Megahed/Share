import { guestReceiveWords } from '@lantern/protocol';
export type Language = 'en' | 'ar';
export function readPreference(key: string): string | null {
  try { return localStorage.getItem('lantern.' + key); } catch { return null; }
}
export function savePreference(key: string, value: string): void {
  try { localStorage.setItem('lantern.' + key, value); } catch { /* Storage may be disabled. */ }
}
export function transferSpeedLimit(): number {
  const value = Number(readPreference('transferSpeedLimit'));
  return value === 10_000_000 || value === 25_000_000 ? value : 0;
}
export function formatBytes(value: bigint | number): string {
  const bytes = Number(value);
  if (!bytes) return '0 B';
  const unit = Math.min(4, Math.max(0, Math.floor(Math.log(bytes) / Math.log(1000))));
  return (bytes / 1000 ** unit).toFixed(unit ? 2 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
}
export function formatSpeed(bytesPerSecond: number, language: Language = 'en'): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return '—';
  const mega = bytesPerSecond >= 1_000_000;
  return (bytesPerSecond / (mega ? 1_000_000 : 1000)).toFixed(2) + ' ' +
    (language === 'ar' ? mega ? 'م.ب/ث' : 'ك.ب/ث' : mega ? 'MB/s' : 'KB/s');
}
export function formatEta(seconds: number | null, language: Language = 'en'): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const index = seconds >= 3600 ? 2 : seconds >= 60 ? 1 : 0;
  return Math.ceil(seconds / [1, 60, 3600][index]!) + (language === 'ar' ? [' ث', ' د', ' س'][index]! : ['s', 'm', 'h'][index]!);
}
export const words = {
  en: {
    ...guestReceiveWords.en,
    transferSpeedLimit: 'Transfer speed limit', unlimited: 'Unlimited', speed10: '10 MB/s', speed25: '25 MB/s', speedLimitFailed: 'Could not save the transfer speed limit. Try again.', autoAcceptSizeLimit: 'Auto-accept size limit', alwaysNoLimit: 'Always (No limit)', upTo100: 'Up to 100 MB', upTo500: 'Up to 500 MB',
    directFilesReady: 'Files ready for direct download for 20 minutes', identicalSkipped: 'Identical · verified and skipped',
    groupLooseFiles: 'Group loose multi-file receives into a dated folder', groupLooseFilesFailed: 'Could not save folder grouping. Finish active transfers and try again.', viewReceivedFiles: 'View received files ({count})', clipboardEmpty: 'Clipboard is empty', sendToDevice: 'Send to {name}',
    paused: 'Paused', pause: 'Pause', resume: 'Resume', batchSent: '{completed} of {total} sent • {failed} failed', batchReceived: '{completed} of {total} received • {failed} failed',
    lastTransferTiming: 'Last LAN transfer timing', handshakeTiming: 'Handshake (including consent)', networkTiming: 'Network and peer wait', publishTiming: 'Disk, hashing and publishing', timingHint: 'Stage totals are summed worker time and may overlap. Native receive measures network reads separately from disk writes. Sender network time includes the remote receipt. Gallery scanning runs after HTTP workers finish.',
    quitConfirmation: 'Transfer in progress — Quit anyway?', keepTransferring: 'Keep transferring', quitApp: 'Quit', openApp: 'Open LanShare', sendClipboard: 'Send Clipboard', clipboardUnavailable: 'Clipboard unavailable or too large', openDownloads: 'Open Downloads Folder', startWithWindows: 'Start with Windows', portConflict: 'Port conflict', portInUse: 'Port {port} is already in use', portConflictHint: 'Close the older LanShare or Node process using port {port}, then choose Retry. Use Task Manager to identify your old process; do not stop unfamiliar services.', retry: 'Retry', exitApp: 'Exit', startupFailed: 'LanShare could not start', startupHint: 'Port 8787 must be available. Check the local server and try again.', insufficientStorage: 'Not enough storage. Select fewer files or free some space.',

    duplicateFiles: 'Duplicate files', autoRename: 'Auto-Rename (1)', skipIdentical: 'Skip Identical', sendToMenu: "Add to Windows 'Send to' Menu", summonHotkey: 'Global summon hotkey', shortcutUnavailable: 'Shortcut unavailable; another app may be using it.', downloadsFolder: 'Downloads folder', changeSaveFolder: 'Change save folder', cleanTempFiles: 'Clean Temp Files', bytesReclaimed: 'bytes reclaimed', filesCleaned: 'files removed', filesNotCleaned: 'could not be cleaned', loadFolderFailed: 'Could not load downloads folder', savePolicyFailed: 'Could not save duplicate policy. Wait for active transfers to finish and try again.', sendToFailed: 'Could not update the Send to menu', hotkeyFailed: 'Could not save hotkey', changeFolderFailed: 'Could not change downloads folder. Wait for active transfers to finish and try again.', cleanupFailed: 'Cleanup failed',
    desktopDiagnostics: 'Desktop Diagnostics', lanCheckFailed: 'LAN check failed', noLanIpv4: 'No active LAN IPv4 address', reachableLocally: 'Reachable locally', unreachableLocally: 'Not reachable locally', reachabilityHint: 'Reachability from other devices is not verified by this local check.', firewallHint: 'Copy the command, review it, then run it in PowerShell as Administrator to allow inbound TCP 8787 on Private networks from the local subnet.', checkLan: 'Check LAN', copyFirewallCommand: 'Copy Firewall Fix Command', commandCopied: 'Command copied', openSavedFile: 'Open', openFolder: 'Open Folder', fileUnavailable: 'File unavailable or no viewer installed', incomingTransferFrom: 'Incoming transfer from',
    advanced: 'Diagnostics & Advanced', autoCopyTrusted: 'Auto-copy text from Trusted Devices', backgroundTransfers: 'Background transfers', batteryOptimization: 'Battery optimization', unknownStatus: 'Unknown', exempt: 'Exempt', restricted: 'Restricted', backgroundHint: 'Allow background activity in your device’s battery settings for long screen-off transfers. Device settings may also require allowing auto-start.', optimizeBackground: 'Optimize for Background Transfers', batteryUnavailable: 'Battery settings unavailable', quickSelfCheck: 'Quick System Self-Check', runSelfCheck: 'Run Quick Self-Check', checking: 'Checking…', checkUnavailable: 'Check unavailable', pass: 'Pass', warn: 'Warn', selfCheckHint: 'Local checks do not verify remote firewall or router access.', selfCheckHealth: 'Server health', selfCheckIpv4: 'Active LAN IPv4', selfCheckPort: 'TCP 8787', selfCheckDownloads: 'Downloads writable', selfCheckSpace: 'Available free space', responding: 'Responding', notChecked: 'Unavailable or not checked', portReady: '8787 ready', portUnavailable: '8787 unavailable or not checked', downloadsWritable: 'Downloads writable', downloadsUnavailable: 'Downloads unavailable or not checked', bytesAvailable: 'bytes available',
    updates: 'Updates', updatesHint: 'Manual GitHub check only. No background checks or automatic downloads.', checkUpdates: 'Check for Updates', updateFailed: 'Could not check for updates. Check your connection and try again.', newVersion: 'New version available', upToDate: 'LanShare is up to date.', viewRelease: 'View release',
    preferLocalTcp: 'Prefer Local TCP on LAN (Skip WebRTC wait)', preferLocalTcpHint: 'On by default. Start immediately with local TCP when the LAN server supports it. Applies to the next connection.', activeTransport: 'Active transport', lanTcpCapability: 'LAN TCP server support', lastTransportError: 'Last transport error', webRtcUnavailable: 'Unavailable — local TCP may still work on LAN',
    stagedItems: 'items staged', removeItem: 'Remove', addMore: 'Add More', clearStaged: 'Clear', diagnostics: 'Connection Diagnostics', localIPs: 'Local LAN IPs', available: 'Available', unavailable: 'Unavailable', copyDiagnostics: 'Copy Diagnostic Report', copyLanUrl: 'Copy LAN URL', networkHints: 'Open LanShare on both devices on the same Wi-Fi. On Windows, use a Private network and allow TCP 8787 through Windows Firewall. Check router client isolation.', soundEffects: 'Completion Sound', soundHint: 'A soft chime when a transfer completes; gentle haptic feedback on Android.',

    sendText: 'Send Text', textDrop: 'Text or link', textHint: 'Paste a text snippet or a link. Sent directly over the encrypted connection.', textLimit: 'Enter text up to 64 KiB (65,536 UTF-8 bytes).', copy: 'Copy', copied: 'Copied', copyFailed: 'Could not copy. Select and copy the text.', openLink: 'Open link', textSession: 'Text is saved locally in the last 50 history items. Clear history to remove it.',
    autoAcceptTrusted: 'Auto-accept from trusted devices', autoAcceptHint: 'Saved device IDs on local LAN only; never in Cloud mode. Unknown devices always need approval. Browser files use browser-managed storage.',
    openPhone: 'Open on Phone', phoneHint: 'Scan with your phone camera on the same Wi-Fi to open this room.', lanSecureHint: 'Phone browsers need HTTPS for transfers. Serve this page over trusted HTTPS to transfer files or text.', lanAddress: 'LAN address',

    nearby: 'Nearby, instantly.', intro: 'A little closer. A lot faster.', description: 'Send files of any size directly to your nearby devices. No accounts. No cloud. Just yours.',
    devices: 'Nearby devices', scanning: 'Looking for nearby devices', online: 'Online', connecting: 'Connecting…', reconnecting: 'Reconnecting…', registering: 'Joining network…', stopped: 'Offline',
    send: 'Send', folders: 'Send folder', drop: 'or drop files & folders anywhere', private: 'Private by design', direct: 'Direct device-to-device', encrypted: 'Encrypted in transit',
    footer: 'Your files take the shortest path.', thisDevice: 'This device', rename: 'Rename device', save: 'Save name', cancel: 'Cancel',
    choose: 'Send to a device', chooseHint: 'Choose a nearby device to send immediately.', empty: 'Your other devices will appear here', emptyHint: 'Open LanShare on another device connected to the same Wi-Fi.',
    accept: 'Accept', decline: 'Decline', incoming: 'Wants to share with you', expires: 'Request expires in', files: 'files', foldersLabel: 'folders',
    sending: 'Sending to', receiving: 'Receiving from', waiting: 'Waiting for permission…', preparing: 'Preparing secure connection…', complete: 'Transfer complete',
    verified: 'SHA-256 verified', completed: 'completed', remaining: 'remaining', speed: 'Speed', eta: 'Time left', file: 'File', of: 'of',
    selectAll: 'Select all', fileSelected: 'file selected', filesSelected: 'files selected', downloadFile: 'Download File',
    close: 'Close', dismiss: 'Dismiss', download: 'Download All as ZIP', browserSaved: 'Verified files saved in browser storage. Download them before leaving; browser storage may be cleared.',
    diskSaved: 'Verified files saved to your chosen folder.', insecure: 'This browser needs a secure connection and WebRTC support. For an HTTP LAN address, install the LanShare Android APK or use HTTPS: start the host with LANTERN_HTTPS=true, trust its certificate, and reopen using https://.',
    unsupported: 'This browser cannot stream safely to disk. Use File System Access or OPFS support over HTTPS.',
    connectionFailed: 'Could not connect directly. Check the same Wi-Fi, firewall, and router AP/client isolation, then try again.',
    failed: 'Transfer failed', cancelled: 'Transfer cancelled', declined: 'Transfer declined', interrupted: 'Connection interrupted',
    theme: 'Toggle color theme', language: 'العربية', browse: 'Browse files', dropTitle: 'Drop files or folders to send', dropHint: 'Files and nested folders are welcome',
    consentHint: 'Choose where to save after accepting. Nothing is sent before your permission.', busy: 'Finish or cancel the current transfer first.',
    storage: 'Preparing destination…', countLimit: 'Select up to 4,096 files and folders.', error: 'Something needs your attention', unknown: 'Nearby device',
    hint: 'Keep this page open on both devices during transfer.',
    pairDevice: 'Pair Device', pairTitle: 'Pair a device', displayCode: 'Show my code', joinCode: 'Enter a code', generateCode: 'Create pairing code',
    pairingCode: 'Your pairing code', pairExpires: 'Code expires in', pairInstructions: 'Enter this code on your other device, or scan the QR code.',
    qrCode: 'Pairing QR code', pairCodeLabel: '4-digit pairing code', qrPasteLabel: 'Paste QR payload', qrPasteHint: 'Paste the LanShare pairing link from another device.',
    join: 'Join device', invalidCode: 'Enter all four digits.', invalidQr: 'This QR payload is invalid or belongs to a different signaling server.',
    pairPending: 'Waiting for the other device to approve…', pairUnavailable: 'Code not found on this server — make sure both devices are on the same host.', pairExpired: 'Pairing code expired. Create a new code to continue.',
    pairCancelled: 'Pairing cancelled.', pairRejected: 'The request was rejected.', pairSuccess: 'Device paired and added nearby.',
    approvePair: 'Allow this device to pair?', pairRequester: 'A device wants to pair with this device.', approve: 'Approve', reject: 'Reject',
    scanningQr: 'Scan a pairing QR code', cameraUnavailable: 'Camera scanning is unavailable in this browser.', stopScan: 'Stop camera',
    settings: 'Settings & privacy', visibility: 'Discovery visibility', everyone: 'Everyone on this Wi-Fi', trustedOnly: 'Trusted Devices Only',
    serverUrl: 'Signaling server URL', serverUrlHint: 'Optional override. Use ws:// for a local IP or wss:// for cloud. Leave empty for automatic discovery.', saveServerUrl: 'Save server URL', serverUrlSaved: 'Server URL saved. Reconnecting…', invalidServerUrl: 'Enter a valid ws(s) URL ending in /ws.',
    trustedDevices: 'Trusted devices', noTrustedDevices: 'No trusted devices yet. Paired devices are remembered here.',
    revoke: 'Remove trust', trust: 'Remember device', recentTransfers: 'History', clearHistory: 'Clear history',
    sent: 'Sent', received: 'Received', transferStatus: 'Status', timestamp: 'Time', totalSize: 'Total size', primaryName: 'Name',
    verifiedBadge: 'SHA-256 verified', statusComplete: 'Completed', statusCancelled: 'Cancelled', statusFailed: 'Failed', statusDeclined: 'Declined', statusInterrupted: 'Interrupted',
    noHistory: 'Completed and interrupted transfers will appear here.', openFile: 'Open file', showInFolder: 'Show in folder',
    connectionMode: 'Connection mode', modeAuto: 'Automatic', modeLan: 'LAN only (default)', modeCloud: 'Cloud', connectionModeHint: 'LAN only keeps discovery on your local network. Automatic can also try cloud signaling. Files transfer directly between devices.', scanningLan: 'Finding a local LanShare server…', rescanLan: 'Rescan', lanLocal: 'LAN Local', hostingOffline: 'Hosting Offline', hostOfflineRoom: 'Host Offline Room', cloudSignaling: 'Cloud Signaling', noServerFound: 'No local server found and no cloud fallback is available.', cloudUnavailable: 'Cloud mode needs a WSS server URL.', folderCount: 'folders', transferCount: 'files'
  },
  ar: {
    ...guestReceiveWords.ar,
    transferSpeedLimit: 'الحد الأقصى لسرعة النقل', unlimited: 'بلا حد', speed10: '١٠ م.ب/ث', speed25: '٢٥ م.ب/ث', speedLimitFailed: 'تعذر حفظ الحد الأقصى لسرعة النقل. حاول مجددًا.', autoAcceptSizeLimit: 'الحد الأقصى للقبول التلقائي', alwaysNoLimit: 'دائمًا (بلا حد)', upTo100: 'حتى ١٠٠ م.ب', upTo500: 'حتى ٥٠٠ م.ب',
    directFilesReady: 'الملفات جاهزة للتنزيل المباشر لمدة 20 دقيقة', identicalSkipped: 'مطابق · تم التحقق والتخطي',
    groupLooseFiles: 'تجميع الملفات المتعددة في مجلد مؤرخ', groupLooseFilesFailed: 'تعذر حفظ تجميع المجلدات. أكمل النقل الجاري ثم حاول مجددًا.', viewReceivedFiles: 'عرض الملفات المستلمة ({count})', clipboardEmpty: 'الحافظة فارغة', sendToDevice: 'إرسال إلى {name}',
    paused: 'متوقف مؤقتاً', pause: 'إيقاف مؤقت', resume: 'استكمال', batchSent: 'تم إرسال {completed} من {total} • فشل {failed}', batchReceived: 'تم استلام {completed} من {total} • فشل {failed}',
    lastTransferTiming: 'توقيت آخر نقل محلي', handshakeTiming: 'المصافحة (تشمل الموافقة)', networkTiming: 'الشبكة وانتظار الجهاز الآخر', publishTiming: 'القرص والتحقق والنشر', timingHint: 'أزمنة المراحل هي مجموع وقت العاملين وقد تتداخل. يقيس الاستقبال الأصلي قراءة الشبكة منفصلة عن الكتابة على القرص. يشمل وقت شبكة المرسل انتظار تأكيد الاستلام. يبدأ فحص المعرض بعد انتهاء عمال HTTP.',
    quitConfirmation: 'يوجد نقل قيد التنفيذ — هل تريد الإغلاق؟', keepTransferring: 'متابعة النقل', quitApp: 'إغلاق', openApp: 'فتح LanShare', sendClipboard: 'إرسال الحافظة', clipboardUnavailable: 'الحافظة غير متاحة أو كبيرة جدًا', openDownloads: 'فتح مجلد التنزيلات', startWithWindows: 'البدء مع ويندوز', portConflict: 'تعارض المنفذ', portInUse: 'المنفذ {port} مستخدم بالفعل', portConflictHint: 'أغلق نسخة LanShare أو عملية Node القديمة التي تستخدم المنفذ {port} ثم اضغط إعادة المحاولة. استخدم مدير المهام لتحديد العملية القديمة ولا توقف خدمات لا تعرفها.', retry: 'إعادة المحاولة', exitApp: 'خروج', startupFailed: 'تعذر بدء LanShare', startupHint: 'يجب أن يكون المنفذ 8787 متاحًا. تحقق من الخادم المحلي وحاول مجددًا.', insufficientStorage: 'مساحة التخزين غير كافية. اختر ملفات أقل أو أفرغ بعض المساحة.',

    duplicateFiles: 'الملفات المكررة', autoRename: 'إعادة التسمية (1)', skipIdentical: 'تخطي الملفات المطابقة', sendToMenu: 'إضافة لقائمة «إرسال إلى» في ويندوز', summonHotkey: 'اختصار إظهار التطبيق', shortcutUnavailable: 'الاختصار غير متاح؛ قد يستخدمه تطبيق آخر.', downloadsFolder: 'مجلد التنزيلات', changeSaveFolder: 'تغيير مجلد الحفظ', cleanTempFiles: 'تنظيف الملفات المؤقتة', bytesReclaimed: 'بايت تم تحريرها', filesCleaned: 'ملفات تمت إزالتها', filesNotCleaned: 'تعذر تنظيفها', loadFolderFailed: 'تعذر تحميل مجلد التنزيلات', savePolicyFailed: 'تعذر حفظ سياسة الملفات المكررة. انتظر اكتمال النقل وحاول مجددًا.', sendToFailed: 'تعذر تحديث قائمة إرسال إلى', hotkeyFailed: 'تعذر حفظ الاختصار', changeFolderFailed: 'تعذر تغيير مجلد الحفظ. انتظر اكتمال النقل وحاول مجددًا.', cleanupFailed: 'تعذر التنظيف',
    desktopDiagnostics: 'تشخيص سطح المكتب', lanCheckFailed: 'تعذر فحص الشبكة', noLanIpv4: 'لا يوجد عنوان IPv4 للشبكة المحلية', reachableLocally: 'متاح محليًا', unreachableLocally: 'غير متاح محليًا', reachabilityHint: 'لا يؤكد هذا الفحص المحلي إمكانية الاتصال من الأجهزة الأخرى.', firewallHint: 'انسخ الأمر وراجعه ثم شغّله في PowerShell كمسؤول للسماح بالمنفذ TCP 8787 على الشبكات الخاصة من الشبكة المحلية.', checkLan: 'فحص الشبكة', copyFirewallCommand: 'نسخ أمر فتح الجدار الناري', commandCopied: 'تم نسخ الأمر', openSavedFile: 'فتح', openFolder: 'فتح المجلد', fileUnavailable: 'الملف غير متاح أو لا يوجد تطبيق لفتحه', incomingTransferFrom: 'طلب استلام من',
    advanced: 'التشخيص والإعدادات المتقدمة', autoCopyTrusted: 'نسخ النصوص تلقائيًا من الأجهزة الموثوقة', backgroundTransfers: 'النقل في الخلفية', batteryOptimization: 'تحسين البطارية', unknownStatus: 'غير معروف', exempt: 'مستثنى', restricted: 'مقيّد', backgroundHint: 'اسمح بالنشاط في الخلفية للنقل الطويل أثناء إطفاء الشاشة. قد تحتاج أيضًا للسماح بالتشغيل التلقائي في إعدادات الجهاز.', optimizeBackground: 'تحسين النقل في الخلفية', batteryUnavailable: 'إعدادات البطارية غير متاحة', quickSelfCheck: 'فحص سريع للاتصال', runSelfCheck: 'فحص سريع للاتصال', checking: 'جارٍ الفحص…', checkUnavailable: 'الفحص غير متاح', pass: 'ناجح', warn: 'تنبيه', selfCheckHint: 'الفحص المحلي لا يؤكد وصول الأجهزة الأخرى عبر الجدار الناري أو الموجّه.', selfCheckHealth: 'صحة الخادم', selfCheckIpv4: 'عنوان الشبكة المحلية', selfCheckPort: 'المنفذ TCP 8787', selfCheckDownloads: 'إمكانية الكتابة في التنزيلات', selfCheckSpace: 'مساحة التخزين المتاحة', responding: 'يستجيب', notChecked: 'غير متاح أو لم يُفحص', portReady: 'المنفذ 8787 جاهز', portUnavailable: 'المنفذ 8787 غير متاح أو لم يُفحص', downloadsWritable: 'التنزيلات قابلة للكتابة', downloadsUnavailable: 'التنزيلات غير متاحة أو لم تُفحص', bytesAvailable: 'بايت متاحة',
    updates: 'التحديثات', updatesHint: 'فحص يدوي فقط عبر GitHub. لا يوجد فحص أو تنزيل تلقائي.', checkUpdates: 'التحقق من التحديثات', updateFailed: 'تعذر التحقق. تحقق من اتصالك وحاول مجددًا.', newVersion: 'إصدار جديد متاح', upToDate: 'التطبيق محدّث.', viewRelease: 'عرض الإصدار',
    preferLocalTcp: 'تفضيل النقل المحلي المباشر (أكثر استقرارًا)', preferLocalTcpHint: 'مفعّل افتراضيًا. ابدأ فورًا عبر TCP المحلي إذا دعمه خادم الشبكة. يُطبّق على الاتصال التالي.', activeTransport: 'وسيلة النقل النشطة', lanTcpCapability: 'دعم الخادم للنقل المحلي TCP', lastTransportError: 'آخر خطأ في النقل', webRtcUnavailable: 'غير متاح — قد يعمل TCP المحلي على الشبكة المحلية',
    stagedItems: 'عناصر جاهزة', removeItem: 'إزالة', addMore: 'إضافة المزيد', clearStaged: 'مسح', diagnostics: 'فحص الاتصال', localIPs: 'عناوين الشبكة المحلية', available: 'متاح', unavailable: 'غير متاح', copyDiagnostics: 'نسخ تقرير التشخيص', copyLanUrl: 'نسخ عنوان الشبكة', networkHints: 'افتح LanShare على الجهازين على شبكة Wi-Fi نفسها. في Windows اختر شبكة خاصة واسمح بمنفذ TCP 8787 في جدار الحماية. تحقق من تعطيل عزل الأجهزة في الموجّه.', soundEffects: 'صوت عند الاكتمال', soundHint: 'نغمة خفيفة عند اكتمال النقل واهتزاز لطيف على أندرويد.',

    sendText: 'إرسال نص', textDrop: 'نص أو رابط', textHint: 'الصق نصاً أو رابطاً. يُرسل مباشرة عبر الاتصال المشفّر.', textLimit: 'أدخل نصاً حتى ٦٤ كيلوبايت (٦٥٥٣٦ بايت UTF-8).', copy: 'نسخ', copied: 'تم النسخ', copyFailed: 'تعذّر النسخ. حدّد النص وانسخه يدوياً.', openLink: 'فتح الرابط', textSession: 'يُحفظ النص محليًا ضمن آخر ٥٠ عنصرًا. امسح السجل لإزالته.',
    autoAcceptTrusted: 'القبول التلقائي من الأجهزة الموثوقة', autoAcceptHint: 'لمعرّفات الأجهزة المحفوظة على الشبكة المحلية فقط، وليس في الوضع السحابي أبدًا. الأجهزة غير المعروفة تتطلب الموافقة دائمًا.',
    openPhone: 'فتح على الهاتف', phoneHint: 'امسح الرمز بكاميرا هاتفك على شبكة Wi-Fi نفسها لفتح هذه الغرفة.', lanSecureHint: 'تتطلب متصفحات الهواتف HTTPS للنقل. شغّل هذه الصفحة عبر HTTPS موثوق لنقل الملفات أو النصوص.', lanAddress: 'عنوان الشبكة المحلية',

    nearby: 'قريب منك، في لحظة.', intro: 'مسافة أقل. سرعة أكبر.', description: 'أرسل ملفاتك بأي حجم مباشرة إلى أجهزتك القريبة. بلا حسابات. بلا سحابة. لك وحدك.',
    devices: 'الأجهزة القريبة', scanning: 'جارٍ البحث عن أجهزة قريبة', online: 'متصل', connecting: 'جارٍ الاتصال…', reconnecting: 'جارٍ إعادة الاتصال…', registering: 'جارٍ الانضمام للشبكة…', stopped: 'غير متصل',
    send: 'إرسال', folders: 'إرسال مجلد', drop: 'أو اسحب الملفات والمجلدات إلى أي مكان', private: 'خصوصيتك أولاً', direct: 'مباشرة بين الأجهزة', encrypted: 'نقل مشفّر',
    footer: 'أقصر طريق لملفاتك.', thisDevice: 'هذا الجهاز', rename: 'تغيير اسم الجهاز', save: 'حفظ الاسم', cancel: 'إلغاء',
    choose: 'اختر جهازاً للإرسال', chooseHint: 'اضغط على جهاز قريب لبدء طلب النقل فوراً.', empty: 'ستظهر أجهزتك الأخرى هنا', emptyHint: 'افتح LanShare على جهاز آخر متصل بشبكة Wi-Fi نفسها.',
    accept: 'قبول', decline: 'رفض', incoming: 'يريد المشاركة معك', expires: 'ينتهي الطلب خلال', files: 'ملفات', foldersLabel: 'مجلدات',
    sending: 'جارٍ الإرسال إلى', receiving: 'جارٍ الاستقبال من', waiting: 'في انتظار الموافقة…', preparing: 'جارٍ تجهيز اتصال آمن…', complete: 'اكتمل النقل',
    verified: 'تم التحقق بـ SHA-256', completed: 'تم', remaining: 'متبقي', speed: 'السرعة', eta: 'الوقت المتبقي', file: 'ملف', of: 'من',
    selectAll: 'تحديد الكل', fileSelected: 'ملف محدد', filesSelected: 'ملفات محددة', downloadFile: 'تنزيل الملف',
    close: 'إغلاق', dismiss: 'تجاهل', download: 'تنزيل الكل (ZIP)', browserSaved: 'حُفظت الملفات الموثّقة في تخزين المتصفح. نزّلها قبل المغادرة؛ قد يمسح المتصفح هذا التخزين.',
    diskSaved: 'حُفظت الملفات الموثّقة في المجلد الذي اخترته.', insecure: 'يحتاج المتصفح إلى اتصال آمن ودعم WebRTC. عند فتح عنوان الشبكة عبر HTTP، ثبّت تطبيق LanShare لأندرويد أو استخدم HTTPS: شغّل المضيف باستخدام LANTERN_HTTPS=true وثق بشهادته ثم افتح الصفحة باستخدام https://.',
    unsupported: 'لا يدعم المتصفح الحفظ الآمن المتدفق. استخدم متصفحاً يدعم File System Access أو OPFS عبر HTTPS.',
    connectionFailed: 'تعذّر الاتصال المباشر. تأكد من شبكة Wi-Fi والجدار الناري وتعطيل عزل الأجهزة في الموجّه ثم أعد المحاولة.',
    failed: 'فشل النقل', cancelled: 'أُلغي النقل', declined: 'رُفض النقل', interrupted: 'انقطع الاتصال',
    theme: 'تبديل المظهر', language: 'English', browse: 'اختيار ملفات', dropTitle: 'أفلت الملفات أو المجلدات للإرسال', dropHint: 'الملفات والمجلدات المتداخلة مرحب بها',
    consentHint: 'اختر مكان الحفظ بعد القبول. لن يبدأ الإرسال دون موافقتك.', busy: 'أكمل النقل الحالي أو ألغِه أولاً.',
    storage: 'جارٍ تجهيز مكان الحفظ…', countLimit: 'اختر حتى ٤٠٩٦ ملف ومجلد.', error: 'أمر يحتاج انتباهك', unknown: 'جهاز قريب',
    hint: 'أبقِ الصفحة مفتوحة على الجهازين أثناء النقل.',
    pairDevice: 'ربط جهاز', pairTitle: 'ربط جهاز', displayCode: 'عرض رمزي', joinCode: 'إدخال رمز', generateCode: 'إنشاء رمز ربط',
    pairingCode: 'رمز الربط الخاص بك', pairExpires: 'ينتهي الرمز خلال', pairInstructions: 'أدخل هذا الرمز على جهازك الآخر أو امسح رمز QR.',
    qrCode: 'رمز QR للربط', pairCodeLabel: 'رمز الربط المكوّن من ٤ أرقام', qrPasteLabel: 'لصق بيانات QR', qrPasteHint: 'الصق رابط LanShare للربط من الجهاز الآخر.',
    join: 'ربط الجهاز', invalidCode: 'أدخل الأرقام الأربعة كاملة.', invalidQr: 'بيانات QR غير صالحة أو تخص خادم إشارة مختلفاً.',
    pairPending: 'بانتظار موافقة الجهاز الآخر…', pairUnavailable: 'لم يُعثر على الرمز في هذا الخادم — تأكد من اتصال الجهازين بالخادم نفسه.', pairExpired: 'انتهت صلاحية رمز الربط. أنشئ رمزاً جديداً للمتابعة.',
    pairCancelled: 'تم إلغاء الربط.', pairRejected: 'تم رفض الطلب.', pairSuccess: 'تم ربط الجهاز وإضافته إلى الأجهزة القريبة.',
    approvePair: 'السماح بربط هذا الجهاز؟', pairRequester: 'يريد جهاز ربط نفسه بهذا الجهاز.', approve: 'موافقة', reject: 'رفض',
    scanningQr: 'امسح رمز QR للربط', cameraUnavailable: 'مسح الرموز بالكاميرا غير متاح في هذا المتصفح.', stopScan: 'إيقاف الكاميرا',
    settings: 'الإعدادات والخصوصية', visibility: 'إمكانية الظهور', everyone: 'الكل على نفس الشبكة', trustedOnly: 'الأجهزة الموثوقة فقط',
    serverUrl: 'عنوان خادم الإشارة', serverUrlHint: 'عنوان اختياري. استخدم ws:// لعنوان محلي أو wss:// للسحابة. اتركه فارغاً للاكتشاف التلقائي.', saveServerUrl: 'حفظ عنوان الخادم', serverUrlSaved: 'تم حفظ العنوان. جارٍ إعادة الاتصال…', invalidServerUrl: 'أدخل عنوان ws(s) صالحاً ينتهي بـ /ws.',
    trustedDevices: 'الأجهزة الموثوقة', noTrustedDevices: 'لا توجد أجهزة موثوقة بعد. ستظهر الأجهزة المرتبطة هنا.',
    revoke: 'إلغاء الثقة', trust: 'تذكّر الجهاز', recentTransfers: 'السجل', clearHistory: 'مسح السجل',
    sent: 'تم الإرسال', received: 'تم الاستلام', transferStatus: 'الحالة', timestamp: 'الوقت', totalSize: 'الحجم الإجمالي', primaryName: 'الاسم',
    verifiedBadge: 'تم التحقق بـ SHA-256', statusComplete: 'اكتمل', statusCancelled: 'أُلغي', statusFailed: 'فشل', statusDeclined: 'مرفوض', statusInterrupted: 'انقطع',
    noHistory: 'ستظهر هنا عمليات النقل المكتملة والمنقطعة.', openFile: 'فتح الملف', showInFolder: 'إظهار في المجلد',
    connectionMode: 'وضع الاتصال', modeAuto: 'تلقائي', modeLan: 'الشبكة المحلية فقط (الافتراضي)', modeCloud: 'السحابي', connectionModeHint: 'يبحث وضع الشبكة المحلية فقط داخل شبكتك. يمكن للوضع التلقائي تجربة الإشارة السحابية أيضًا. تُنقل الملفات مباشرة بين الأجهزة.', scanningLan: 'جارٍ البحث عن خادم LanShare محلي…', rescanLan: 'إعادة البحث', lanLocal: 'اتصال محلي', hostingOffline: 'استضافة محلية دون إنترنت', hostOfflineRoom: 'استضافة شبكة محلية', cloudSignaling: 'إشارة سحابية', noServerFound: 'لم يُعثر على خادم محلي ولا يوجد عنوان سحابي بديل.', cloudUnavailable: 'يحتاج الوضع السحابي إلى عنوان خادم WSS.', folderCount: 'مجلدات', transferCount: 'ملفات'
  }
} as const;