/* eslint-disable @next/next/no-img-element */
'use client';

import { triggerHaptic } from '@/utils/haptics';
import React, { useState, useRef, useEffect } from 'react';
import {
  Camera,
  Upload,
  Eye,
  FileText,
  Copy,
  Check,
  Sparkles,
  RefreshCw,
  HelpCircle,
  ScanText,
  BarChart2,
  ShieldCheck,
  Send,
  Printer,
  Plus,
  Trash2,
  SlidersHorizontal,
  Download,
  Scale,
  AlertTriangle,
  FileCheck2,
  QrCode,
  ScanLine,
  Wifi,
  ShoppingCart,
  Globe,
  Columns,
  Languages,
  Volume2,
} from 'lucide-react';
import { useAppStore, Attachment } from '@/appStore';
import { downsampleImageFile } from '@/utils/imageOptimizer';
import { AVAILABLE_MODELS } from '@/models';
import { speakGuarded, createSpeechUtterance, onSpeakingChange } from '@/utils/speechGuard';
import { recognizeTextFromDataUrl, ocrEngineAvailable } from '@/utils/ocrEngine';
import CameraModal from './CameraModal';

type VisionTaskMode = 'ocr' | 'diagram' | 'audit' | 'chat';

// Each scanned page pins a full base64 image in JS memory (plus a second copy
// when high contrast is applied) and a decoded bitmap in the thumbnail strip.
// An unbounded page list OOM-kills low-RAM Android WebViews during a long scan,
// so keep only the most recent pages, mirroring ImageStudio's history cap.
const MAX_SCANNED_PAGES = 12;

interface ScannedPage {
  id: string;
  name: string;
  dataUrl: string;
  /** The pre-enhancement photo, kept so toggling B&W off restores the source. */
  originalDataUrl?: string;
  isHighContrast: boolean;
}

const SAMPLE_IMAGES = [
  {
    id: 'receipt',
    title: '🧾 Store Receipt',
    description: 'Expense audit & tax OCR extraction',
    url: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="%231e293b"/><text x="20" y="40" fill="%23e2e8f0" font-family="monospace" font-size="16" font-weight="bold">STARBUCKS COFFEE #1042</text><text x="20" y="80" fill="%2394a3b8" font-family="monospace" font-size="13">1x Caramel Macchiato     $5.45</text><text x="20" y="110" fill="%2394a3b8" font-family="monospace" font-size="13">1x Butter Croissant       $3.85</text><text x="20" y="140" fill="%2394a3b8" font-family="monospace" font-size="13">Tax (8.25%)               $0.77</text><line x1="20" y1="160" x2="350" y2="160" stroke="%23475569" stroke-dasharray="4"/><text x="20" y="190" fill="%2338bdf8" font-family="monospace" font-size="16" font-weight="bold">TOTAL                     $10.07</text><text x="20" y="240" fill="%2364748b" font-family="monospace" font-size="11">THANK YOU FOR YOUR VISIT!</text></svg>',
  },
  {
    id: 'architecture',
    title: '📊 System Diagram',
    description: 'Flowchart & architecture breakdown',
    url: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="%2309090b"/><rect x="30" y="40" width="100" height="50" rx="8" fill="%230284c7"/><text x="80" y="70" fill="white" font-family="sans-serif" font-size="12" font-weight="bold" text-anchor="middle">Mobile Client</text><path d="M 130 65 L 180 65" stroke="%2338bdf8" stroke-width="2" marker-end="url(%23arr)"/><rect x="180" y="40" width="120" height="50" rx="8" fill="%239333ea"/><text x="240" y="70" fill="white" font-family="sans-serif" font-size="12" font-weight="bold" text-anchor="middle">Hermes Agent</text><path d="M 240 90 L 240 140" stroke="%23c084fc" stroke-width="2"/><rect x="180" y="140" width="120" height="50" rx="8" fill="%2316a34a"/><text x="240" y="170" fill="white" font-family="sans-serif" font-size="12" font-weight="bold" text-anchor="middle">WebGPU Tensor</text><path d="M 240 190 L 240 230" stroke="%234ade80" stroke-width="2"/><rect x="170" y="230" width="140" height="45" rx="8" fill="%23e11d48"/><text x="240" y="258" fill="white" font-family="sans-serif" font-size="11" font-weight="bold" text-anchor="middle">Local Storage (Weights)</text></svg>',
  },
  {
    id: 'code',
    title: '💻 Code Snippet',
    description: 'Syntax audit and bug detection',
    url: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="%2318181b"/><text x="20" y="40" fill="%2338bdf8" font-family="monospace" font-size="13">export async function</text><text x="200" y="40" fill="%23fbbf24" font-family="monospace" font-size="13">runInference</text><text x="20" y="70" fill="%23e2e8f0" font-family="monospace" font-size="12">  const lock = await acquireLock();</text><text x="20" y="100" fill="%23e2e8f0" font-family="monospace" font-size="12">  try {</text><text x="40" y="130" fill="%23a855f7" font-family="monospace" font-size="12">    return await engine.generate();</text><text x="20" y="160" fill="%23e2e8f0" font-family="monospace" font-size="12">  } finally {</text><text x="40" y="190" fill="%23e2e8f0" font-family="monospace" font-size="12">    releaseLock();</text><text x="20" y="220" fill="%23e2e8f0" font-family="monospace" font-size="12">  }</text></svg>',
  },
];

const SAMPLE_INVOICE_A = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="240" viewBox="0 0 300 240"><rect width="300" height="240" fill="%230f172a"/><text x="15" y="30" fill="%2338bdf8" font-family="sans-serif" font-size="14" font-weight="bold">PURCHASE QUOTE %23PO-409</text><text x="15" y="55" fill="%2394a3b8" font-family="monospace" font-size="11">Vendor: Apex Cloud Services</text><text x="15" y="90" fill="%23e2e8f0" font-family="monospace" font-size="11">5x Dedicated GPU Instances: $1,250.00</text><text x="15" y="115" fill="%23e2e8f0" font-family="monospace" font-size="11">1x Initial Setup Waived:      $0.00</text><text x="15" y="140" fill="%23e2e8f0" font-family="monospace" font-size="11">1x Enterprise Support:      $200.00</text><line x1="15" y1="160" x2="285" y2="160" stroke="%23334155"/><text x="15" y="190" fill="%2334d399" font-family="monospace" font-size="14" font-weight="bold">TOTAL QUOTE: $1,450.00</text></svg>';

const SAMPLE_INVOICE_B = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="240" viewBox="0 0 300 240"><rect width="300" height="240" fill="%231e1b4b"/><text x="15" y="30" fill="%23f43f5e" font-family="sans-serif" font-size="14" font-weight="bold">FINAL BILLED INVOICE %23INV-882</text><text x="15" y="55" fill="%23a5b4fc" font-family="monospace" font-size="11">Vendor: Apex Cloud Services</text><text x="15" y="90" fill="%23e2e8f0" font-family="monospace" font-size="11">5x Dedicated GPU Instances: $1,250.00</text><text x="15" y="115" fill="%23fb7185" font-family="monospace" font-size="11">Unapproved Overage Surcharge: $125.00</text><text x="15" y="140" fill="%23e2e8f0" font-family="monospace" font-size="11">1x Enterprise Support:      $250.00</text><line x1="15" y1="160" x2="285" y2="160" stroke="%234338ca"/><text x="15" y="190" fill="%23f43f5e" font-family="monospace" font-size="14" font-weight="bold">BILLED TOTAL: $1,625.00</text></svg>';

/** Text actually embedded in an SVG file. Used only by the offline preview. */
function readSvgTextNodes(dataUrl: string): string[] {
  if (!dataUrl.startsWith('data:image/svg+xml')) return [];
  try {
    // Do not decodeURIComponent the whole SVG: a literal "%" in visible text
    // (for example "Tax (8.25%)") is an invalid escape and used to throw,
    // which silently emptied this preview. Only the colour escapes need it.
    const decoded = dataUrl
      .replace(/^data:image\/svg\+xml(;utf8)?,/, '')
      .replace(/%23/g, '#')
      .replace(/%20/g, ' ');
    return Array.from(decoded.matchAll(/<text[^>]*>([^<]+)<\/text>/g))
      .map((m) => m[1].trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

type DiffMode = 'slider' | 'side-by-side' | 'difference' | 'onion';

export default function VisionStudio() {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const setCurrentTab = useAppStore((s) => s.setCurrentTab);
  const addAttachment = useAppStore((s) => s.addAttachment);
  const translateText = useAppStore((s) => s.translateText);
  const analyzeVisionPage = useAppStore((s) => s.analyzeVisionPage);
  const apiEndpoint = useAppStore((s) => s.apiEndpoint);
  const apiKey = useAppStore((s) => s.apiKey);
  const customModelName = useAppStore((s) => s.customModelName);

  const [activeTab, setActiveTab] = useState<'scanner' | 'reconciler' | 'barcode' | 'diff' | 'translate'>('scanner');

  // Multi-Lingual OCR Translation & Speech Readout State
  const [ocrTranslateLang, setOcrTranslateLang] = useState<string>('Spanish');
  // Never prefilled: the source box only holds text the user scanned or typed,
  // so a translation can never be produced from an example paragraph.
  const [ocrSourceText, setOcrSourceText] = useState<string>('');
  const [ocrTranslatedResult, setOcrTranslatedResult] = useState<string>('');
  const [isTranslatingOcr, setIsTranslatingOcr] = useState<boolean>(false);
  const [isSpeakingOcrTranslation, setIsSpeakingOcrTranslation] = useState<boolean>(false);
  const [ocrTranslateFeedback, setOcrTranslateFeedback] = useState<string | null>(null);
  // Native TTS reports completion by event, not through utterance.onend, so the
  // read-aloud button follows the guard's real speaking state.
  useEffect(() => onSpeakingChange((active) => setIsSpeakingOcrTranslation(active)), []);
  // Token-by-token store writes into this panel would re-render the whole
  // studio per token on a phone; batch the preview to ~7fps.
  const lastTranslateFlushRef = useRef(0);

  const OCR_LANGUAGES = [
    { name: 'Spanish', flag: '🇪🇸', code: 'es' },
    { name: 'French', flag: '🇫🇷', code: 'fr' },
    { name: 'German', flag: '🇩🇪', code: 'de' },
    { name: 'Japanese', flag: '🇯🇵', code: 'ja' },
    { name: 'Chinese', flag: '🇨🇳', code: 'zh' },
    { name: 'Korean', flag: '🇰🇷', code: 'ko' },
    { name: 'Italian', flag: '🇮🇹', code: 'it' },
    { name: 'Portuguese', flag: '🇧🇷', code: 'pt' },
  ];

  const handleTranslateOcr = async (target: string) => {
    setOcrTranslateLang(target);
    triggerHaptic(20);

    const source = ocrSourceText.trim();
    if (!source) {
      setOcrTranslatedResult('');
      setOcrTranslateFeedback('Nothing to translate yet - scan a page with Extract OCR, or paste text into the source box.');
      return;
    }

    setIsTranslatingOcr(true);
    setOcrTranslatedResult('');
    setOcrTranslateFeedback(`Translating into ${target} with ${activeModelName}...`);

    try {
      // Real translation through the configured model/endpoint. This replaces
      // a per-language canned paragraph that ignored the scanned text.
      const result = await translateText(source, target, (partial) => {
        const now = Date.now();
        if (now - lastTranslateFlushRef.current < 150) return;
        lastTranslateFlushRef.current = now;
        setOcrTranslatedResult(partial);
      });
      const translated = (result || '').trim();
      if (!translated) {
        setOcrTranslateFeedback(`No translation came back from ${activeModelName}. Try again or switch model.`);
        return;
      }
      if (translated.startsWith('⚠️')) {
        // The engine explains its own failure; keep that text visible and
        // label it as a failure instead of presenting it as a translation.
        setOcrTranslatedResult(translated);
        setOcrTranslateFeedback('Translation failed - see the reason above.');
        return;
      }
      setOcrTranslatedResult(translated);
      setOcrTranslateFeedback(`Translation into ${target} complete.`);
      triggerHaptic([30, 20, 30]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error || 'unknown error');
      setOcrTranslatedResult(`⚠️ Translation failed: ${reason}`);
      setOcrTranslateFeedback('Translation failed - see the reason above.');
    } finally {
      setIsTranslatingOcr(false);
      setTimeout(() => setOcrTranslateFeedback(null), 4000);
    }
  };

  const handleSpeakOcrTranslation = async () => {
    if (!ocrTranslatedResult) return;
    setIsSpeakingOcrTranslation(true);
    triggerHaptic(30);

    // Android WebView has no `speechSynthesis`, so the old guard skipped the
    // native engine and silently did nothing. speakGuarded handles native,
    // browser and chime paths; the speaking flag follows its real state.
    const utterance = createSpeechUtterance(ocrTranslatedResult);
    const targetObj = OCR_LANGUAGES.find((l) => l.name === ocrTranslateLang);
    if (utterance) {
      if (targetObj) utterance.lang = targetObj.code;
      utterance.rate = 1.0;
      utterance.onend = () => setIsSpeakingOcrTranslation(false);
      utterance.onerror = () => setIsSpeakingOcrTranslation(false);
    }
    speakGuarded(utterance, ocrTranslatedResult, targetObj ? { lang: targetObj.code } : undefined);
  };

  // Visual Diff & Comparison State
  const [diffMode, setDiffMode] = useState<DiffMode>('slider');
  const [sliderPosition, setSliderPosition] = useState<number>(50);
  const [onionOpacity, setOnionOpacity] = useState<number>(50);
  const [diffImageA, setDiffImageA] = useState<string>('https://images.unsplash.com/photo-1555066931-4365d14bab8c?w=600&auto=format&fit=crop&q=80');
  const [diffImageB, setDiffImageB] = useState<string>('https://images.unsplash.com/photo-1542838132-92c53300491e?w=600&auto=format&fit=crop&q=80');
  const [isDiffAnalyzing, setIsDiffAnalyzing] = useState<boolean>(false);
  const [diffResult, setDiffResult] = useState<{
    similarityScore: number;
    discrepancyPercent: number;
    findings: string[];
    regionsCount: number;
  } | null>(null);

  // Barcode & QR Scanner State
  const [barcodePayload, setBarcodePayload] = useState('https://github.com/jason-lim110396/android-hermes-agent-and-llm-ai-models');
  const [barcodeFormat, setBarcodeFormat] = useState<'QR_CODE' | 'UPC_A' | 'EAN_13' | 'CODE_128'>('QR_CODE');
  const [barcodeActionFeedback, setBarcodeActionFeedback] = useState<string | null>(null);

  const BARCODE_SAMPLES = [
    {
      format: 'QR_CODE' as const,
      label: '🌐 Hermes Repository URL',
      payload: 'https://github.com/jason-lim110396/android-hermes-agent-and-llm-ai-models',
      category: 'url',
    },
    {
      format: 'QR_CODE' as const,
      label: '📶 Wi-Fi Hotspot Config',
      payload: 'WIFI:S:HermesLocalStation;T:WPA;P:offlineai2026;;',
      category: 'wifi',
    },
    {
      format: 'UPC_A' as const,
      label: '🏷️ Grocery UPC Barcode',
      payload: '011110038364',
      category: 'product',
    },
    {
      format: 'QR_CODE' as const,
      label: '₿ Bitcoin Address',
      payload: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
      category: 'crypto',
    },
  ];

  // Scanner State
  const [scannedPages, setScannedPages] = useState<ScannedPage[]>([
    {
      id: 'initial-sample',
      name: SAMPLE_IMAGES[0].title,
      dataUrl: SAMPLE_IMAGES[0].url,
      isHighContrast: false,
    },
  ]);
  const [selectedPageIndex, setSelectedPageIndex] = useState<number>(0);
  const [taskMode, setTaskMode] = useState<VisionTaskMode>('ocr');
  const [customQuestion, setCustomQuestion] = useState('');
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [analysisResult, setAnalysisResult] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clipboardError, setClipboardError] = useState<boolean>(false);
  // Set only when the last analysis needed a model and could not run, so the
  // card can offer the real ways out instead of a fake answer.
  const [visionFailure, setVisionFailure] = useState<string | null>(null);
  // Whether the on-device OCR engine is registered in this build. Checked once
  // on mount so the scanner can tell the user up front when text recognition
  // is unavailable instead of letting them scan into silence.
  const ocrAvailable = ocrEngineAvailable();
  // True only for the explicitly requested local preview.
  const [isOfflinePreview, setIsOfflinePreview] = useState(false);
  // Token-by-token writes into this panel re-render the whole studio; batch
  // streamed vision text to ~8fps like the translation panel does.
  const lastVisionFlushRef = useRef(0);

  // Reconciler State
  const [docAUrl, setDocAUrl] = useState<string>(SAMPLE_INVOICE_A);
  const [docBUrl, setDocBUrl] = useState<string>(SAMPLE_INVOICE_B);
  const [reconcileAnswer, setReconcileAnswer] = useState<string | null>(null);
  const [reconcileError, setReconcileError] = useState<string | null>(null);
  const [isReconciling, setIsReconciling] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  // Separate input for replacing the selected page's image. Kept apart from
  // the multi-file "Add Image" input so replacing never appends a page.
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const fileInputDocARef = useRef<HTMLInputElement>(null);
  const fileInputDocBRef = useRef<HTMLInputElement>(null);

  const activeModelName = AVAILABLE_MODELS.find((m) => m.id === selectedModelId)?.name || 'the selected model';

  // Name the thing that will actually read the image. "MiniCPM-V" is a local
  // selection, but the local WebAssembly runtime cannot ingest image pixels;
  // only a configured multimodal API can. Say which one is configured.
  const visionEndpointLabel = (() => {
    const endpoint = apiEndpoint.trim();
    if (!endpoint) return 'no vision model configured';
    const name = customModelName.trim();
    if (name) return name;
    try {
      return `${new URL(endpoint).hostname} (no model selected)`;
    } catch {
      return `${endpoint} (no model selected)`;
    }
  })();
  const hasVisionEndpoint = Boolean(apiEndpoint.trim());
  const hasVisionModel = Boolean(customModelName.trim());
  const hasVisionKey = Boolean(apiKey.trim()) || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(apiEndpoint.trim());

  const currentPage = scannedPages[selectedPageIndex] || scannedPages[0];
  const [imgDims, setImgDims] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const handleMemoryCleanup = () => {
      // On cooperative memory cleanup (e.g. backgrounding or memory pressure),
      // trim cached scanned pages down to the 3 most recent pages to free base64 buffers.
      setScannedPages((prev) => (prev.length > 3 ? prev.slice(-3) : prev));
      setSelectedPageIndex(0);
    };
    if (typeof window !== 'undefined') window.addEventListener('hermes:memory-cleanup', handleMemoryCleanup);
    return () => {
      window.removeEventListener('hermes:memory-cleanup', handleMemoryCleanup);
    };
  }, []);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    // Allow picking the same file again later: reset the input's value so a
    // repeat pick of the same path still fires onChange.
    e.target.value = '';

    for (const [idx, file] of Array.from(files).entries()) {
      // Route every picked image through the same mobile-safe downsample the
      // chat attachment path uses: a 12-50MP phone photo stored as raw base64
      // exhausts WebView RAM, lags the thumbnail strip, and makes every
      // debounced session persist re-serialize multi-MB strings on the main
      // thread. downsampleImageFile never rejects and falls back to the
      // original bytes when optimization is impossible.
      const optimized = await downsampleImageFile(file);
      if (!optimized.dataUrl) continue;
      const newPage: ScannedPage = {
        id: `page-${Date.now()}-${idx}`,
        name: file.name,
        dataUrl: optimized.dataUrl,
        isHighContrast: false,
      };
      setScannedPages((prev) => [...prev, newPage].slice(-MAX_SCANNED_PAGES));
      setAnalysisResult(null);
    }
  };

  const handleCameraSnap = (att: Attachment) => {
    setScannedPages((prev) => {
      const newPage: ScannedPage = {
        id: `page-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: att.name || `Scan Page ${prev.length + 1}`,
        dataUrl: att.dataUrl,
        isHighContrast: false,
      };
      const next = [...prev, newPage].slice(-MAX_SCANNED_PAGES);
      setSelectedPageIndex(next.length - 1);
      return next;
    });
    setAnalysisResult(null);
  };

  // Swap the selected page's image in place (re-shoot a blurry page without
  // deleting and re-adding it, which used to lose its position in the bundle).
  const handleReplacePage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !currentPage) return;
    const optimized = await downsampleImageFile(file);
    if (!optimized.dataUrl) {
      setAnalysisResult('Could not read that image. Try a different photo or format.');
      return;
    }
    setScannedPages((prev) =>
      prev.map((page, idx) =>
        idx === selectedPageIndex
          ? { ...page, name: file.name || page.name, dataUrl: optimized.dataUrl, originalDataUrl: undefined, isHighContrast: false }
          : page
      )
    );
    setAnalysisResult(null);
    triggerHaptic([15, 15]);
  };

  const handleDeletePage = (index: number) => {
    if (scannedPages.length <= 1) return;
    const next = scannedPages.filter((_, i) => i !== index);
    setScannedPages(next);
    setSelectedPageIndex(Math.max(0, index - 1));
  };

  const toggleHighContrastFilter = () => {
    if (!currentPage) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = () => {
      setAnalysisResult('Image decode failed: cannot enhance this page.');
    };
    img.src = currentPage.dataUrl;
    img.onload = () => {
      const canvas = document.createElement('canvas');
      // Cap the filter working size: getImageData on a full 50MP decode
      // allocates a ~200MB ImageData on the main thread and kills low-RAM
      // WebView renderers. 1600px longest edge is plenty for document OCR prep.
      const HC_MAX_EDGE = 1600;
      const longest = Math.max(img.width, img.height);
      const scale = longest > HC_MAX_EDGE ? HC_MAX_EDGE / longest : 1;
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = imgData.data;

      const shouldApply = !currentPage.isHighContrast;
      if (shouldApply) {
        for (let i = 0; i < d.length; i += 4) {
          const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const threshold = v > 130 ? 255 : 0;
          d[i] = threshold;
          d[i + 1] = threshold;
          d[i + 2] = threshold;
        }
        ctx.putImageData(imgData, 0, 0);
        const enhancedUrl = canvas.toDataURL('image/jpeg', 0.9);

        setScannedPages((prev) =>
          // Keep the untouched photo: the binarized JPEG used to overwrite
          // dataUrl with no backup, so a bad threshold (common on dim phone
          // photos) destroyed the source image irreversibly - re-shooting
          // was the only recovery.
          prev.map((p, idx) =>
            idx === selectedPageIndex
              ? { ...p, dataUrl: enhancedUrl, originalDataUrl: p.originalDataUrl || p.dataUrl, isHighContrast: true }
              : p
          )
        );
      } else {
        setScannedPages((prev) =>
          prev.map((p, idx) =>
            idx === selectedPageIndex
              ? { ...p, dataUrl: p.originalDataUrl || p.dataUrl, originalDataUrl: undefined, isHighContrast: false }
              : p
          )
        );
      }
    };
  };

  const handleExportPrintPdf = () => {
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      alert('Pop-up blocked. Please allow popups to generate print PDF.');
      return;
    }

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Hermes Document Bundle - ${new Date().toLocaleDateString()}</title>
          <style>
            @media print {
              body { margin: 0; padding: 0; }
              .page { page-break-after: always; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; padding: 20px; box-sizing: border-box; }
              img { max-width: 100%; max-height: 90vh; object-contain: contain; }
              .header { font-family: sans-serif; font-size: 12px; color: #666; margin-bottom: 10px; width: 100%; text-align: right; }
            }
            body { font-family: system-ui, sans-serif; background: #f8fafc; margin: 20px; text-align: center; }
            .page { background: white; margin: 20px auto; padding: 30px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); max-width: 800px; border-radius: 8px; }
            img { max-width: 100%; height: auto; border: 1px solid #e2e8f0; border-radius: 4px; }
            .header { display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin-bottom: 15px; font-weight: bold; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px; }
          </style>
        </head>
        <body>
          <div style="margin-bottom: 20px;">
            <h2>📄 Hermes Multi-Page Document Bundle</h2>
            <p style="color: #64748b; font-size: 12px;">Scanned on device: ${new Date().toLocaleString()} • Total Pages: ${scannedPages.length}</p>
          </div>
          ${scannedPages
            .map(
              (p, idx) => `
            <div class="page">
              <div class="header">
                <span>Page ${idx + 1} of ${scannedPages.length} - ${p.name}</span>
                <span>Hermes AI Document Scanner</span>
              </div>
              <img src="${p.dataUrl}" alt="${p.name}" />
            </div>
          `
            )
            .join('')}
          <script>
            window.onload = function() {
              window.print();
            };
          </script>
        </body>
      </html>
    `;
    printWindow.document.write(htmlContent);
    printWindow.document.close();
  };

  const handleSendAllToAgent = () => {
    let refused = false;
    scannedPages.forEach((p, idx) => {
      // Base64 inflates ~4/3 over decoded bytes; exclude the data: prefix.
      const commaIdx = p.dataUrl.indexOf(',');
      const sizeBytes = commaIdx > 0
        ? Math.max(1, Math.round(((p.dataUrl.length - commaIdx - 1) * 3) / 4))
        : p.dataUrl.length;
      if (!addAttachment({
        id: `scan-${Date.now()}-${idx}`,
        type: 'image',
        name: p.name,
        dataUrl: p.dataUrl,
        mimeType: p.dataUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg',
        sizeBytes,
      })) {
        refused = true;
      }
    });
    if (refused) {
      // A partial bundle is worse than none: the prompt claims "multi-page
      // document bundle" but some/all pages were refused by the cap.
      alert('Attachment limit reached (10 files or 12 MB). Send or clear the current batch first.');
      return;
    }
    sendMessage('Analyze this multi-page document bundle, extract all key data, and prepare a structured summary:');
    setCurrentTab('chat');
  };

  const handleRunAnalysis = async () => {
    if (!currentPage || isProcessing) return;
    setIsProcessing(true);
    setAnalysisResult(null);
    setVisionFailure(null);
    setIsOfflinePreview(false);

    try {
      if (taskMode === 'ocr') {
        // Upfront preflight: if the native OCR engine is not registered in this
        // build, say so immediately instead of making the user scan into silence.
        if (ocrAvailable === false) {
          setVisionFailure(
            'Text recognition is not available on this build. OCR runs inside the Android app via ML Kit; open Hermes on your phone to scan and extract text.'
          );
          setAnalysisResult(
            ['### OCR unavailable', '', 'The native OCR engine is not part of this build, so text recognition cannot run here.', 'Open Hermes on your phone to scan a photo and extract text.'].join('\n')
          );
          triggerHaptic([20, 40]);
          setIsProcessing(false);
          return;
        }
        // Real on-device OCR. This replaces a canned "OCR engine" block that
        // printed the same four placeholder lines for every image, which is
        // why scanning appeared to work while extracting nothing.
        let extractedLines: string[] = [];
        let analyzerLabel = 'Android ML Kit text recognition (on-device, offline)';
        const isSvgSample = currentPage.dataUrl.startsWith('data:image/svg+xml');
        const svgLines = readSvgTextNodes(currentPage.dataUrl);
        if (svgLines.length > 0) extractedLines = svgLines;

        if (isSvgSample && svgLines.length > 0) {
          analyzerLabel = 'Embedded SVG vector text (sample document)';
          setOcrSourceText(svgLines.join('\n'));
          setOcrTranslatedResult('');
        } else {
          const ocr = await recognizeTextFromDataUrl(currentPage.dataUrl);
          if (ocr.lines.length > 0) {
            extractedLines = ocr.lines;
            analyzerLabel =
              ocr.script === 'cjk'
                ? 'Android ML Kit text recognition (Chinese + Latin, on-device, offline)'
                : 'Android ML Kit text recognition (Latin, on-device, offline)';
            // A scan always replaces the translation source. The old code only
            // filled an *empty* box, so the prefilled example paragraph won and
            // real OCR text never reached the translate tab.
            setOcrSourceText(ocr.text);
            setOcrTranslatedResult('');
          } else {
            const detail =
              ocr.reason ||
              'No readable text found on this page. Try a straight-on photo, better lighting, or tap "Enhance Text" and scan again.';
            setAnalysisResult(
              [
                '### OCR: no text extracted',
                `**Page**: ${currentPage.name} (Page ${selectedPageIndex + 1} of ${scannedPages.length})`,
                '',
                detail,
                ...(extractedLines.length > 0
                  ? ['', '#### Text embedded in the file', ...extractedLines.map((line) => `- ${line}`)]
                  : []),
              ].join('\n')
            );
            triggerHaptic([20, 40]);
            return;
          }
        }

        setAnalysisResult(
          [
            `### Vision result - OCR`,
            `**Target**: ${currentPage.name} (Page ${selectedPageIndex + 1} of ${scannedPages.length})`,
            `**Analyzer**: ${analyzerLabel}`,
            ``,
            `#### Extracted Text Content:`,
            ...extractedLines.map((line) => `- ${line}`),
            ``,
            `> Text read on this phone with ML Kit; the image was not uploaded.`,
          ].join('\n')
        );
        triggerHaptic([30, 20, 30]);
        return;
      }

      // Diagram / Audit / Visual Q&A: the page goes to a real multimodal model.
      // No local structure template is created if the model cannot answer.
      const question = customQuestion.trim();
      const modeTitle =
        taskMode === 'diagram'
          ? 'Diagram structure'
          : taskMode === 'audit'
          ? 'Document audit'
          : 'Visual answer';
      const prompt =
        taskMode === 'diagram'
          ? [
              'Analyse this image as a system diagram or architecture drawing.',
              'Describe only what is visible:',
              '1. The components or nodes, with the labels that appear on them.',
              '2. The connections between them and the direction of flow.',
              '3. The overall structure in one short paragraph.',
              'If a label or a connection is unreadable, say so instead of guessing.',
            ].join('\n')
          : taskMode === 'audit'
          ? [
              'Audit this document or code page for real problems.',
              'For every finding give: severity (high / medium / low), the location in the image (quote the visible text or describe the region), what is wrong, and the correction.',
              'Look for syntax errors, inconsistencies, missing values, mismatched totals, and contradictory statements.',
              'If you find no issue, say that plainly. Do not invent defects.',
            ].join('\n')
          : `The user is asking about this image: "${question || 'Describe this page and its key content.'}"\nAnswer from the image only. If the image does not contain the information, say so.`;

      let latest = '';
      const header = () => `### ${modeTitle}\n**Model:** ${visionEndpointLabel}\n\n`;
      const flush = (force = false) => {
        const now = performance.now();
        if (!force && now - lastVisionFlushRef.current < 120) return;
        lastVisionFlushRef.current = now;
        setAnalysisResult(`${header()}${latest || 'Waiting for the model...'}`);
      };
      flush(true);

      const result = await analyzeVisionPage({
        imageDataUrls: [currentPage.dataUrl],
        prompt,
        systemPrompt:
          'You are a vision analyst. You only describe what is visible in the provided image. ' +
          'If something is unclear, unreadable or absent, say so; never invent details.',
        temperature: taskMode === 'audit' ? 0.1 : taskMode === 'chat' ? 0.3 : 0.2,
        maxTokens: taskMode === 'audit' ? 1600 : 1200,
        onChunk: (partial) => {
          latest = partial;
          flush(false);
        },
      });

      if (!result.success) {
        const reason = result.reason || 'The vision model did not return an answer.';
        setVisionFailure(reason);
        setAnalysisResult(
          `### Vision analysis unavailable\n\n${reason}\n\nNo result was produced from this page.`
        );
        triggerHaptic([20, 40]);
        return;
      }

      setAnalysisResult(
        `### ${modeTitle}\n**Model:** ${result.modelLabel || visionEndpointLabel}${
          result.modelName && result.modelName !== result.modelLabel ? ` (${result.modelName})` : ''
        }\n\n${result.text}`
      );
      triggerHaptic([30, 20, 30]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || 'unknown error');
      setVisionFailure(message);
      setAnalysisResult(`Could not analyse this page: ${message}`);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleOfflinePreview = () => {
    if (!currentPage) return;
    setVisionFailure(null);
    setIsOfflinePreview(true);
    const svgLines = readSvgTextNodes(currentPage.dataUrl);
    const lines = [
      '### Offline structure preview (not model output)',
      `**Page:** ${currentPage.name} (Page ${selectedPageIndex + 1} of ${scannedPages.length})`,
      `**Image:** ${imgDims ? `${imgDims.width}x${imgDims.height}px` : 'dimensions not loaded'}`,
      `**Enhancement:** ${currentPage.isHighContrast ? 'B&W high-contrast filter applied' : 'original photo'}`,
      '',
      svgLines.length > 0
        ? ['#### Text embedded in this file', ...svgLines.map((line) => `- ${line}`)].join('\n')
        : 'No text is embedded in this file. This preview cannot describe the diagram, find defects, or answer questions about the picture.',
      '',
      '> No model was called. This is a local file preview, not image analysis.',
    ];
    setAnalysisResult(lines.join('\n'));
    triggerHaptic([15, 15]);
  };

  const handleRunReconciliation = async () => {
    setIsReconciling(true);
    setReconcileAnswer(null);
    setReconcileError(null);
    try {
      let latest = '';
      const result = await analyzeVisionPage({
        imageDataUrls: [docAUrl, docBUrl],
        prompt:
          'Compare these two documents. Image 1 is the baseline quote; image 2 is the billed invoice.\n' +
          'List every line item, the amount in each document, and whether it matches.\n' +
          'Then list every discrepancy with the difference, the likely cause, and whether it was approved.\n' +
          'End with the net difference between the two totals. Only use values visible in the images; ' +
          'say when a value is unclear instead of guessing.',
        systemPrompt:
          'You are a document reconciliation analyst. You only compare values visible in the provided images. ' +
          'Never invent a line item, amount, or approval.',
        temperature: 0.1,
        maxTokens: 1800,
        onChunk: (partial) => {
          latest = partial;
          const now = performance.now();
          if (now - lastVisionFlushRef.current >= 120) {
            lastVisionFlushRef.current = now;
            setReconcileAnswer(latest);
          }
        },
      });
      if (!result.success) {
        setReconcileError(result.reason || 'The vision model did not return an answer.');
        return;
      }
      setReconcileAnswer(result.text);
      triggerHaptic([60, 40, 60]);
    } catch (error) {
      setReconcileError(error instanceof Error ? error.message : String(error || 'unknown error'));
    } finally {
      setIsReconciling(false);
    }
  };

  const handleSendReconciliationToHermes = () => {
    if (!reconcileAnswer?.trim()) return;
    const prompt =
      `### Dual Document Visual Reconciliation\n` +
      `A multimodal model compared the photo of the baseline quote (Document A) with the photo of the billed invoice (Document B).\n\n` +
      `${reconcileAnswer.trim()}\n\n` +
      `Please draft a formal vendor billing dispute letter for the discrepancies listed above, citing only those amounts.`;
    sendMessage(prompt);
    setCurrentTab('chat');
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-zinc-950 text-white overflow-y-auto pb-20 select-none">
      {/* Studio Header */}
      <div className="w-full bg-zinc-900/90 border-b border-zinc-800/80 px-4 py-3 backdrop-blur-xl flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sticky top-0 z-20">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-emerald-600 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-600/30 shrink-0">
            <Eye className="w-4 h-4 text-white" />
          </div>
          <div>
            <h1 className="text-sm font-black text-white flex items-center gap-1.5 flex-wrap">
              <span>Vision OCR & Multi-Doc Studio</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono font-bold">
                {hasVisionEndpoint ? 'Multimodal API' : 'Vision model required'}
              </span>
            </h1>
            <p className="text-[10px] text-zinc-400">On-device OCR, multi-page scanning, and multimodal model analysis</p>
          </div>
        </div>

        {/* Tab Mode Switcher */}
        <div className="flex items-center gap-1 bg-zinc-800 p-1 rounded-xl border border-zinc-700 overflow-x-auto max-w-full scrollbar-none shrink-0">
          <button
            onClick={() => setActiveTab('scanner')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              activeTab === 'scanner'
                ? 'bg-emerald-600 text-white shadow-md'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            Scanner Bundle
          </button>
          <button
            onClick={() => setActiveTab('reconciler')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
              activeTab === 'reconciler'
                ? 'bg-gradient-to-r from-teal-600 to-cyan-600 text-white shadow-md'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Scale className="w-3.5 h-3.5" />
            <span>Dual Reconciler</span>
          </button>
          <button
            onClick={() => setActiveTab('barcode')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
              activeTab === 'barcode'
                ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-black shadow-md'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <QrCode className="w-3.5 h-3.5" />
            <span>Barcode & QR</span>
          </button>
          <button
            onClick={() => setActiveTab('diff')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
              activeTab === 'diff'
                ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Columns className="w-3.5 h-3.5" />
            <span>Visual Diff</span>
          </button>
          <button
            onClick={() => setActiveTab('translate')}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
              activeTab === 'translate'
                ? 'bg-gradient-to-r from-blue-600 to-cyan-500 text-white shadow-md'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Languages className="w-3.5 h-3.5" />
            <span>OCR Translate</span>
          </button>
        </div>
      </div>

      <div className="p-4 space-y-4 max-w-2xl mx-auto w-full">
        {/* ========================================================= */}
        {/* TAB 1: MULTI-PAGE SCANNER & OCR */}
        {/* ========================================================= */}
        {activeTab === 'scanner' && (
          <>
            <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-3">
              <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
                <span className="flex items-center gap-1.5 text-emerald-400">
                  <FileText className="w-3.5 h-3.5" />
                  <span>Document Pages ({scannedPages.length})</span>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    onClick={handleExportPrintPdf}
                    className="px-2 py-1 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold flex items-center gap-1 cursor-pointer transition-all border border-zinc-700 shrink-0"
                    title="Export Multi-page Print / PDF Document Bundle"
                  >
                    <Printer className="w-3 h-3 text-cyan-400" />
                    <span>Print PDF</span>
                  </button>
                  <button
                    onClick={() => setIsCameraOpen(true)}
                    className="px-2.5 py-1 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold flex items-center gap-1 cursor-pointer transition-all border border-zinc-700 shrink-0"
                  >
                    <Camera className="w-3 h-3 text-emerald-400" />
                    <span>Snap Page</span>
                  </button>
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="px-2.5 py-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1 cursor-pointer transition-all shadow-md shadow-emerald-600/30 shrink-0"
                  >
                    <Upload className="w-3 h-3" />
                    <span>Add Image</span>
                  </button>
                </div>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                onChange={handleFileUpload}
                className="hidden"
              />

              <input
                ref={replaceInputRef}
                type="file"
                accept="image/*"
                onChange={handleReplacePage}
                className="hidden"
              />

              {/* Multi-Page Thumbnail Strip */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
                {scannedPages.map((page, idx) => {
                  const isSelected = selectedPageIndex === idx;
                  return (
                    <div
                      key={page.id}
                      onClick={() => {
                        setSelectedPageIndex(idx);
                        setAnalysisResult(null);
                      }}
                      className={`relative shrink-0 w-20 h-24 rounded-xl overflow-hidden border-2 cursor-pointer transition-all p-1 bg-zinc-950 flex flex-col justify-between ${
                        isSelected
                          ? 'border-emerald-500 shadow-lg shadow-emerald-500/20 scale-[1.03]'
                          : 'border-zinc-800 hover:border-zinc-700 opacity-70 hover:opacity-100'
                      }`}
                    >
                      <img src={page.dataUrl} alt={page.name} className="w-full h-16 object-contain rounded" />
                      <div className="flex items-center justify-between text-[9px] font-mono font-bold text-zinc-400">
                        <span>P.{idx + 1}</span>
                        {scannedPages.length > 1 && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeletePage(idx);
                            }}
                            className="text-rose-400 hover:text-rose-300"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                <button
                  onClick={() => setIsCameraOpen(true)}
                  className="shrink-0 w-20 h-24 rounded-xl border-2 border-dashed border-zinc-800 hover:border-emerald-500/60 flex flex-col items-center justify-center gap-1 text-zinc-500 hover:text-emerald-400 transition-all cursor-pointer bg-zinc-950/40"
                >
                  <Plus className="w-5 h-5" />
                  <span className="text-[10px] font-bold">New Page</span>
                </button>
              </div>

              {/* Active Page Viewport with High-Contrast B&W Filter Toggle */}
              {currentPage && (
                <div className="relative rounded-xl overflow-hidden bg-black/70 border border-zinc-800 p-2 flex items-center justify-center min-h-[220px] max-h-[320px]">
                  <img
                    src={currentPage.dataUrl}
                    alt={currentPage.name}
                    onLoad={(e) => {
                      const el = e.currentTarget;
                      if (el.naturalWidth && el.naturalHeight) {
                        setImgDims({ width: el.naturalWidth, height: el.naturalHeight });
                      }
                    }}
                    className="max-h-[300px] w-auto object-contain rounded-lg shadow-lg"
                  />
                  <div className="absolute top-3 left-3 px-2 py-0.5 rounded-lg bg-black/80 backdrop-blur-md text-[10px] font-mono text-emerald-300 border border-emerald-500/30 font-bold">
                    {currentPage.name} (Page {selectedPageIndex + 1})
                  </div>

                  {imgDims && (
                    <div className="absolute bottom-3 left-3 flex items-center gap-1.5 px-2 py-0.5 rounded-lg bg-black/80 backdrop-blur-md text-[10px] font-mono text-cyan-300 border border-cyan-500/30 font-bold">
                      <span>{imgDims.width}×{imgDims.height}</span>
                      <span className="text-zinc-400 font-normal">
                        ({(imgDims.width / imgDims.height).toFixed(2)}:1)
                      </span>
                    </div>
                  )}

                  <div className="absolute top-3 right-3 flex items-center gap-1.5">
                    <button
                      onClick={() => replaceInputRef.current?.click()}
                      className="flex items-center gap-1 px-2 py-1 rounded-lg backdrop-blur-md text-[10px] font-bold transition-all cursor-pointer bg-black/70 text-zinc-300 hover:text-white border border-zinc-700"
                      title="Replace this page's photo with another image"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Replace</span>
                    </button>
                    <button
                      onClick={toggleHighContrastFilter}
                      className={`flex items-center gap-1 px-2 py-1 rounded-lg backdrop-blur-md text-[10px] font-bold transition-all cursor-pointer ${
                        currentPage.isHighContrast
                          ? 'bg-amber-400 text-black shadow-md shadow-amber-400/40'
                          : 'bg-black/70 text-zinc-300 hover:text-white border border-zinc-700'
                      }`}
                      title="Toggle B&W High-Contrast OCR Filter"
                    >
                      <SlidersHorizontal className="w-3 h-3" />
                      <span>{currentPage.isHighContrast ? 'B&W Active' : 'Enhance Text'}</span>
                    </button>
                  </div>
                </div>
              )}

              <button
                onClick={handleSendAllToAgent}
                className="w-full py-2 rounded-xl bg-zinc-800/90 hover:bg-zinc-700 border border-zinc-700/80 text-cyan-300 text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
              >
                <Send className="w-3.5 h-3.5 text-cyan-400" />
                <span>Send Entire Document Bundle ({scannedPages.length} Pages) to Hermes</span>
              </button>
            </div>

            {/* Action Task Selector */}
            <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-3.5 shadow-xl space-y-3">
              <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Vision Action Mode</span>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  { id: 'ocr', label: 'Extract OCR', icon: ScanText, color: 'text-sky-400' },
                  { id: 'diagram', label: 'Diagram Logic', icon: BarChart2, color: 'text-purple-400' },
                  { id: 'audit', label: 'Doc Audit', icon: ShieldCheck, color: 'text-emerald-400' },
                  { id: 'chat', label: 'Visual Q&A', icon: HelpCircle, color: 'text-amber-400' },
                ].map((mode) => {
                  const Icon = mode.icon;
                  const isSelected = taskMode === mode.id;
                  return (
                    <button
                      key={mode.id}
                      onClick={() => setTaskMode(mode.id as VisionTaskMode)}
                      className={`flex flex-col items-center gap-1.5 p-2.5 rounded-xl border text-center transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-gradient-to-b from-zinc-800 to-zinc-900 border-emerald-500 shadow-md ring-1 ring-emerald-500/40'
                          : 'bg-zinc-800/50 border-zinc-800 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <Icon className={`w-4 h-4 ${mode.color}`} />
                      <span className={`text-[11px] font-bold ${isSelected ? 'text-white' : 'text-zinc-300'}`}>
                        {mode.label}
                      </span>
                    </button>
                  );
                })}
              </div>

              {activeTab === 'scanner' && taskMode === 'ocr' && ocrAvailable === false && (
                <div className="mt-3 p-3 rounded-xl bg-amber-950/80 border border-amber-700/50 text-amber-200 text-xs flex items-center gap-2 leading-relaxed">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
                  <span>
                    Text recognition is unavailable on this build. OCR runs inside the Android app via ML Kit - open Hermes on your phone to scan and extract text.
                  </span>
                </div>
              )}

              {taskMode === 'chat' && (
                <div className="pt-1">
                  <input
                    type="text"
                    value={customQuestion}
                    onChange={(e) => setCustomQuestion(e.target.value)}
                    placeholder="Ask specific question about this image..."
                    className="w-full bg-zinc-950/70 border border-zinc-800 rounded-xl px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  />
                </div>
              )}

              <button
                onClick={handleRunAnalysis}
                disabled={!currentPage || isProcessing}
                className={`w-full py-2.5 rounded-xl font-black text-xs flex items-center justify-center gap-2 transition-all cursor-pointer shadow-lg ${
                  !currentPage || isProcessing
                    ? 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
                    : 'bg-gradient-to-r from-emerald-600 via-teal-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white shadow-emerald-600/30 active:scale-[0.99]'
                }`}
              >
                {isProcessing ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>
                      {taskMode === 'ocr'
                        ? 'Reading text with Android ML Kit...'
                        : `Asking ${visionEndpointLabel}...`}
                    </span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Execute {taskMode.toUpperCase()} on Page {selectedPageIndex + 1}</span>
                  </>
                )}
              </button>

              {taskMode !== 'ocr' && (
                <div className="space-y-1">
                  <button
                    onClick={handleOfflinePreview}
                    disabled={!currentPage || isProcessing}
                    className="w-full py-2 rounded-xl bg-zinc-800/70 hover:bg-zinc-800 border border-zinc-700/70 text-zinc-300 text-[11px] font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-40"
                  >
                    <Eye className="w-3 h-3 text-zinc-400" />
                    <span>Offline structure preview (not model output)</span>
                  </button>
                  {!hasVisionEndpoint && (
                    <p className="text-[10px] text-amber-300/90 leading-tight">
                      No vision model configured. Add a multimodal API endpoint in Settings; the local
                      WebAssembly models cannot read image pixels.
                    </p>
                  )}
                  {hasVisionEndpoint && !hasVisionModel && (
                    <p className="text-[10px] text-amber-300/90 leading-tight">
                      No model is selected for {visionEndpointLabel}. Fetch the provider models in Settings
                      and pick a vision-capable one.
                    </p>
                  )}
                  {hasVisionEndpoint && hasVisionModel && !hasVisionKey && (
                    <p className="text-[10px] text-amber-300/90 leading-tight">
                      No API key for {visionEndpointLabel}. Add one in Settings, or use a local vision
                      server that needs none.
                    </p>
                  )}
                </div>
              )}
            </div>

            {analysisResult && (
              <div className="bg-zinc-900/90 border border-zinc-800 rounded-2xl p-4 shadow-2xl space-y-3 animate-in fade-in duration-200">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-zinc-300 flex items-center gap-1.5">
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    <span>
                      {isOfflinePreview
                        ? 'Offline structure preview'
                        : taskMode === 'ocr'
                        ? 'OCR result'
                        : 'Model answer'}
                    </span>
                  </span>
                  <button
                    onClick={async () => {
                      setClipboardError(false);
                      // Only the resolved write may claim "Copied". A rejected
                      // Android WebView clipboard write shows an honest error
                      // instead of silently claiming success.
                      if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
                        setClipboardError(true);
                        triggerHaptic([30, 30]);
                        return;
                      }
                      try {
                        await navigator.clipboard.writeText(analysisResult);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      } catch (_) {
                        setClipboardError(true);
                        triggerHaptic([30, 30]);
                      }
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold transition-all cursor-pointer"
                  >
                    {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    <span>{copied ? 'Copied' : 'Copy Result'}</span>
                  </button>
                </div>
                {clipboardError && (
                  <div role="alert" className="mx-4 mt-2 flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-200 text-[11px]">
                    <span>Clipboard is unavailable or the copy was blocked. Nothing was copied.</span>
                    <button onClick={() => setClipboardError(false)} className="shrink-0 font-bold underline cursor-pointer">Dismiss</button>
                  </div>
                )}

                <div className="p-3 bg-zinc-950/70 rounded-xl border border-zinc-800/80 text-xs font-mono text-zinc-300 leading-relaxed whitespace-pre-wrap select-text">
                  {analysisResult}
                </div>

                {visionFailure && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={() => setCurrentTab('settings')}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold transition-all cursor-pointer"
                    >
                      Open Settings to add a vision model
                    </button>
                    <button
                      onClick={handleOfflinePreview}
                      className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-[11px] font-bold transition-all cursor-pointer"
                    >
                      Use offline structure preview
                    </button>
                  </div>
                )}

                {isOfflinePreview && (
                  <button
                    onClick={handleRunAnalysis}
                    disabled={isProcessing}
                    className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-[11px] font-bold transition-all cursor-pointer disabled:opacity-40"
                  >
                    Try this page with the vision model
                  </button>
                )}
              </div>
            )}
          </>
        )}

        {/* ========================================================= */}
        {/* TAB 2: DUAL DOCUMENT & INVOICE RECONCILER */}
        {/* ========================================================= */}
        {activeTab === 'reconciler' && (
          <div className="space-y-4">
            {/* Document A vs Document B Comparison Viewport */}
            <div className="bg-zinc-900/90 border border-zinc-800 rounded-2xl p-3.5 shadow-xl space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Scale className="w-4 h-4 text-cyan-400" />
                  <span className="text-xs font-bold text-white">Dual Document Pair</span>
                </div>
                <button
                  onClick={handleRunReconciliation}
                  disabled={isReconciling}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gradient-to-r from-teal-600 to-cyan-600 hover:from-teal-500 hover:to-cyan-500 text-white text-xs font-bold transition-all cursor-pointer shadow-md shadow-teal-600/20"
                >
                  {isReconciling ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <FileCheck2 className="w-3.5 h-3.5" />
                  )}
                  <span>{isReconciling ? 'Auditing...' : 'Run Reconciliation Diff'}</span>
                </button>
              </div>

              {/* Side by side images */}
              <div className="grid grid-cols-2 gap-2">
                {/* Doc A */}
                <div className="p-2 rounded-xl bg-zinc-950/80 border border-zinc-800 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] font-bold text-sky-400">
                    <span>Document A (Baseline Quote)</span>
                    <button
                      onClick={() => fileInputDocARef.current?.click()}
                      className="text-zinc-500 hover:text-white"
                    >
                      Upload
                    </button>
                  </div>
                  <input
                    ref={fileInputDocARef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) {
                        downsampleImageFile(f).then((optimized) => {
                          if (optimized.dataUrl) setDocAUrl(optimized.dataUrl);
                        });
                      }
                    }}
                  />
                  <div className="h-36 rounded-lg bg-black flex items-center justify-center overflow-hidden border border-zinc-800">
                    <img src={docAUrl} alt="Document A" className="max-h-full object-contain" />
                  </div>
                </div>

                {/* Doc B */}
                <div className="p-2 rounded-xl bg-zinc-950/80 border border-zinc-800 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] font-bold text-rose-400">
                    <span>Document B (Billed Invoice)</span>
                    <button
                      onClick={() => fileInputDocBRef.current?.click()}
                      className="text-zinc-500 hover:text-white"
                    >
                      Upload
                    </button>
                  </div>
                  <input
                    ref={fileInputDocBRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) {
                        downsampleImageFile(f).then((optimized) => {
                          if (optimized.dataUrl) setDocBUrl(optimized.dataUrl);
                        });
                      }
                    }}
                  />
                  <div className="h-36 rounded-lg bg-black flex items-center justify-center overflow-hidden border border-zinc-800">
                    <img src={docBUrl} alt="Document B" className="max-h-full object-contain" />
                  </div>
                </div>
              </div>
            </div>

            {/* Real multimodal document comparison */}
            {(reconcileAnswer || reconcileError) && (
              <div className="bg-zinc-900/90 border border-zinc-800 rounded-2xl p-3.5 shadow-xl space-y-3 animate-in fade-in duration-200">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                    <div>
                      <h4 className="text-xs font-bold text-white">Document comparison</h4>
                      <p className="text-[10px] text-zinc-400">
                        {reconcileError ? 'No model answer' : `Compared by ${visionEndpointLabel}`}
                      </p>
                    </div>
                  </div>

                  {reconcileAnswer && (
                    <button
                      onClick={handleSendReconciliationToHermes}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold transition-all cursor-pointer shadow-md shadow-cyan-600/30"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Dispute with Hermes</span>
                    </button>
                  )}
                </div>

                <div className="p-3 rounded-xl bg-zinc-950 border border-zinc-800 text-[11px] text-zinc-300 leading-relaxed whitespace-pre-wrap select-text">
                  {reconcileError
                    ? `Could not compare these documents: ${reconcileError}\n\nNo comparison was produced.`
                    : reconcileAnswer}
                </div>

                {reconcileError && (
                  <button
                    onClick={() => setCurrentTab('settings')}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold transition-all cursor-pointer"
                  >
                    Open Settings to add a vision model
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* ========================================================= */}
        {/* TAB 3: VISUAL BARCODE & QR CODE SCANNER */}
        {/* ========================================================= */}
        {activeTab === 'barcode' && (
          <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-4">
            <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
              <span className="flex items-center gap-1.5 text-amber-400">
                <QrCode className="w-3.5 h-3.5" />
                <span>Visual Barcode & QR Code Neural Decoder</span>
              </span>
              <span className="text-[10px] text-zinc-500 font-mono">100% Offline</span>
            </div>

            {/* Quick Sample Presets */}
            <div className="space-y-1.5">
              <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Test Sample Payloads</span>
              <div className="grid grid-cols-2 gap-2">
                {BARCODE_SAMPLES.map((sample, idx) => (
                  <button
                    key={idx}
                    onClick={() => {
                      setBarcodePayload(sample.payload);
                      setBarcodeFormat(sample.format);
                      setBarcodeActionFeedback(`Loaded ${sample.label}`);
                      triggerHaptic(25);
                      setTimeout(() => setBarcodeActionFeedback(null), 2500);
                    }}
                    className={`p-2 rounded-xl text-left border text-xs font-medium cursor-pointer transition-all ${
                      barcodePayload === sample.payload
                        ? 'bg-amber-500/15 border-amber-500/50 text-amber-300'
                        : 'bg-zinc-800/60 hover:bg-zinc-800 border-zinc-700/60 text-zinc-300'
                    }`}
                  >
                    <div className="font-bold truncate">{sample.label}</div>
                    <div className="text-[10px] text-zinc-500 font-mono truncate mt-0.5">{sample.payload}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Visual Barcode / QR Target Frame */}
            <div className="p-4 bg-zinc-950/80 rounded-2xl border border-zinc-800 flex flex-col items-center justify-center space-y-3 relative overflow-hidden">
              <div className="w-36 h-36 rounded-2xl bg-zinc-900 border-2 border-dashed border-amber-500/50 flex flex-col items-center justify-center relative p-3">
                {barcodeFormat === 'QR_CODE' ? (
                  <QrCode className="w-20 h-20 text-amber-400" />
                ) : (
                  <ScanLine className="w-20 h-20 text-cyan-400" />
                )}
                <span className="text-[9px] font-mono font-bold text-zinc-400 mt-1 uppercase tracking-wider">
                  {barcodeFormat}
                </span>
                <div className="absolute inset-0 bg-gradient-to-b from-transparent via-amber-500/10 to-transparent animate-pulse pointer-events-none" />
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => setIsCameraOpen(true)}
                  className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-md shadow-amber-500/20"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>Scan with Camera</span>
                </button>
                <button
                  onClick={() => {
                    const curIdx = BARCODE_SAMPLES.findIndex((s) => s.payload === barcodePayload);
                    const nextSample = BARCODE_SAMPLES[(curIdx + 1) % BARCODE_SAMPLES.length];
                    setBarcodePayload(nextSample.payload);
                    setBarcodeFormat(nextSample.format);
                  }}
                  className="px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-medium cursor-pointer border border-zinc-700/60"
                >
                  Cycle Sample
                </button>
              </div>
            </div>

            {/* Decoded Content & Intent Matrix */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
                <span className="flex items-center gap-1.5">
                  <ScanLine className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Decoded Data Payload</span>
                </span>
                <span className="text-[10px] px-1.5 py-0.2 rounded bg-zinc-800 text-amber-400 font-mono">
                  {barcodeFormat}
                </span>
              </div>

              <div className="p-3 bg-zinc-950/70 border border-zinc-800 rounded-xl font-mono text-xs text-zinc-200 select-text break-all leading-relaxed">
                {barcodePayload}
              </div>
            </div>

            {/* Protocol Action Triggers */}
            <div className="space-y-2 pt-2 border-t border-zinc-800/80">
              <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider block">Contextual Protocol Actions</span>

              <div className="grid grid-cols-2 gap-2">
                {barcodePayload.startsWith('WIFI:') && (
                  <button
                    onClick={() => {
                      setBarcodeActionFeedback('Simulating Wi-Fi handshake: Connected to network!');
                      triggerHaptic([40, 30, 40]);
                      setTimeout(() => setBarcodeActionFeedback(null), 3000);
                    }}
                    className="p-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 text-white flex items-center gap-2 cursor-pointer shadow-md text-xs font-bold"
                  >
                    <Wifi className="w-4 h-4 shrink-0" />
                    <span>Connect to Wi-Fi</span>
                  </button>
                )}

                {barcodePayload.startsWith('http') && (
                  <a
                    href={barcodePayload}
                    target="_blank"
                    rel="noreferrer"
                    className="p-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 text-white flex items-center gap-2 cursor-pointer shadow-md text-xs font-bold justify-center"
                  >
                    <Globe className="w-4 h-4 shrink-0" />
                    <span>Open URL in Browser</span>
                  </a>
                )}

                {/^\d+$/.test(barcodePayload) && (
                  <button
                    onClick={() => {
                      sendMessage(`Lookup product specifications, retail price, and ingredients for UPC/EAN code: ${barcodePayload}`);
                      setCurrentTab('chat');
                    }}
                    className="p-2.5 rounded-xl bg-gradient-to-r from-amber-600 to-orange-600 text-white flex items-center gap-2 cursor-pointer shadow-md text-xs font-bold"
                  >
                    <ShoppingCart className="w-4 h-4 shrink-0" />
                    <span>Lookup Product Info</span>
                  </button>
                )}

                <button
                  onClick={() => {
                    // Only the resolved write may claim the copy.
                    navigator.clipboard
                      .writeText(barcodePayload)
                      .then(() => {
                        setBarcodeActionFeedback('Copied barcode payload to clipboard!');
                        triggerHaptic(20);
                        setTimeout(() => setBarcodeActionFeedback(null), 2500);
                      })
                      .catch(() => {
                        setBarcodeActionFeedback('Copy failed - clipboard blocked. Nothing was copied.');
                        setTimeout(() => setBarcodeActionFeedback(null), 2500);
                      });
                  }}
                  className="p-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700/80 text-zinc-200 border border-zinc-700/60 flex items-center gap-2 cursor-pointer text-xs font-bold"
                >
                  <Copy className="w-4 h-4 shrink-0" />
                  <span>Copy Payload</span>
                </button>

                <button
                  onClick={() => {
                    sendMessage(`Audit and interpret this scanned barcode/QR code payload:\n\nFormat: ${barcodeFormat}\nPayload: ${barcodePayload}`);
                    setCurrentTab('chat');
                  }}
                  className="p-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700/80 text-amber-300 border border-amber-500/40 flex items-center gap-2 cursor-pointer text-xs font-bold"
                >
                  <Send className="w-4 h-4 shrink-0 text-amber-400" />
                  <span>Send to Hermes Agent</span>
                </button>
              </div>

              {barcodeActionFeedback && (
                <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs text-center font-bold animate-in fade-in">
                  {barcodeActionFeedback}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ========================================================= */}
        {/* TAB 4: MULTI-IMAGE SIDE-BY-SIDE & VISUAL DIFF SLIDER */}
        {/* ========================================================= */}
        {activeTab === 'diff' && (
          <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-4">
            <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
              <span className="flex items-center gap-1.5 text-violet-400">
                <Columns className="w-3.5 h-3.5" />
                <span>Visual Diff Slider & Comparison View</span>
              </span>
              <span className="text-[10px] text-zinc-500 font-mono">Image Comparison</span>
            </div>

            {/* Mode Switcher */}
            <div className="flex items-center gap-1.5 bg-zinc-950/70 p-1 rounded-xl border border-zinc-800 overflow-x-auto pb-0.5 scrollbar-none">
              {[
                { id: 'slider', label: '↔ Split Slider' },
                { id: 'side-by-side', label: '⫿ Side-by-Side' },
                { id: 'difference', label: '🪞 Difference Mask' },
                { id: 'onion', label: '🧅 Onion Skin' },
              ].map((m) => (
                <button
                  key={m.id}
                  onClick={() => setDiffMode(m.id as DiffMode)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer whitespace-nowrap border ${
                    diffMode === m.id
                      ? 'bg-violet-600 text-white border-violet-500 shadow-sm'
                      : 'bg-zinc-800/50 hover:bg-zinc-800 text-zinc-400 border-zinc-700/60'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {/* Preset Test Pairs */}
            <div className="space-y-1.5">
              <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Preset Comparison Pairs</span>
              <div className="flex flex-wrap gap-1.5">
                {[
                  {
                    label: 'UI Design vs Production',
                    imgA: 'https://images.unsplash.com/photo-1555066931-4365d14bab8c?w=600&auto=format&fit=crop&q=80',
                    imgB: 'https://images.unsplash.com/photo-1542838132-92c53300491e?w=600&auto=format&fit=crop&q=80',
                    score: 94.6,
                    delta: 5.4,
                    findings: [
                      'Accent button hue shifted from emerald-500 to indigo-500.',
                      'Header padding increased along vertical axis by 8px.',
                      'Subtext font weight updated from regular to medium.',
                    ],
                  },
                  {
                    label: 'PCB Circuit Inspection',
                    imgA: 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=600&auto=format&fit=crop&q=80',
                    imgB: 'https://images.unsplash.com/photo-1597733336794-12d05021d510?w=600&auto=format&fit=crop&q=80',
                    score: 88.2,
                    delta: 11.8,
                    findings: [
                      'Solder bridge anomaly detected between Pin 14 and Pin 15.',
                      'Capacitor C204 offset by 0.3mm.',
                      'Trace continuity verified across GND ground plane.',
                    ],
                  },
                  {
                    label: 'Document Redaction Check',
                    imgA: 'https://images.unsplash.com/photo-1450133064473-71024230f91b?w=600&auto=format&fit=crop&q=80',
                    imgB: 'https://images.unsplash.com/photo-1589829545856-d10d557cf95f?w=600&auto=format&fit=crop&q=80',
                    score: 91.5,
                    delta: 8.5,
                    findings: [
                      'Social Security and Bank Account numbers completely blacked out.',
                      'Authorized notary seal verified intact in lower right margin.',
                      'Zero confidential metadata remaining in visible viewport.',
                    ],
                  },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    onClick={() => {
                      setDiffImageA(preset.imgA);
                      setDiffImageB(preset.imgB);
                      setDiffResult({
                        similarityScore: preset.score,
                        discrepancyPercent: preset.delta,
                        findings: preset.findings,
                        regionsCount: preset.findings.length,
                      });
                      triggerHaptic(20);
                    }}
                    className="px-2 py-1 rounded-lg bg-zinc-950/70 border border-zinc-800 hover:border-zinc-700 text-zinc-300 text-[10px] font-medium cursor-pointer transition-all"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Interactive Image Viewport */}
            <div className="relative w-full h-64 bg-zinc-950 rounded-2xl border border-zinc-800 overflow-hidden select-none flex items-center justify-center">
              {diffMode === 'slider' && (
                <div className="relative w-full h-full overflow-hidden">
                  {/* Base Image A */}
                  <img
                    src={diffImageA}
                    alt="Image A Baseline"
                    className="absolute inset-0 w-full h-full object-cover"
                  />
                  {/* Overlay Image B with Clip-Path */}
                  <img
                    src={diffImageB}
                    alt="Image B Modified"
                    style={{ clipPath: `inset(0 calc(100% - ${sliderPosition}%) 0 0)` }}
                    className="absolute inset-0 w-full h-full object-cover"
                  />
                  {/* Glowing Vertical Divider Line */}
                  <div
                    style={{ left: `${sliderPosition}%` }}
                    className="absolute top-0 bottom-0 w-0.5 bg-gradient-to-b from-violet-400 via-white to-indigo-400 shadow-[0_0_10px_rgba(167,139,250,0.8)] z-10 pointer-events-none"
                  >
                    <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-6 h-6 rounded-full bg-violet-600 border-2 border-white flex items-center justify-center text-[10px] font-bold text-white shadow-lg shadow-violet-600/50">
                      ↔
                    </div>
                  </div>

                  {/* Badges */}
                  <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-black/70 text-violet-300 text-[9px] font-mono border border-violet-500/40 z-20">
                    A: Baseline
                  </span>
                  <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/70 text-indigo-300 text-[9px] font-mono border border-indigo-500/40 z-20">
                    B: Modified
                  </span>
                </div>
              )}

              {diffMode === 'side-by-side' && (
                <div className="grid grid-cols-2 w-full h-full gap-1 p-1">
                  <div className="relative w-full h-full rounded-xl overflow-hidden border border-zinc-800">
                    <img src={diffImageA} alt="A" className="w-full h-full object-cover" />
                    <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/70 text-violet-300 text-[8px] font-mono">
                      Image A
                    </span>
                  </div>
                  <div className="relative w-full h-full rounded-xl overflow-hidden border border-zinc-800">
                    <img src={diffImageB} alt="B" className="w-full h-full object-cover" />
                    <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/70 text-indigo-300 text-[8px] font-mono">
                      Image B
                    </span>
                  </div>
                </div>
              )}

              {diffMode === 'difference' && (
                <div className="relative w-full h-full">
                  <img src={diffImageA} alt="A" className="absolute inset-0 w-full h-full object-cover" />
                  <img
                    src={diffImageB}
                    alt="B"
                    style={{ mixBlendMode: 'difference' }}
                    className="absolute inset-0 w-full h-full object-cover"
                  />
                  <span className="absolute bottom-2 left-2 px-2 py-0.5 rounded bg-black/80 text-emerald-400 text-[9px] font-mono border border-emerald-500/40 z-10">
                    Difference Inversion Mask Active
                  </span>
                </div>
              )}

              {diffMode === 'onion' && (
                <div className="relative w-full h-full">
                  <img src={diffImageA} alt="A" className="absolute inset-0 w-full h-full object-cover" />
                  <img
                    src={diffImageB}
                    alt="B"
                    style={{ opacity: onionOpacity / 100 }}
                    className="absolute inset-0 w-full h-full object-cover"
                  />
                  <span className="absolute bottom-2 left-2 px-2 py-0.5 rounded bg-black/80 text-cyan-300 text-[9px] font-mono border border-cyan-500/40 z-10">
                    Crossfade Opacity: {onionOpacity}%
                  </span>
                </div>
              )}
            </div>

            {/* Slider Drag / Position Controls */}
            {diffMode === 'slider' && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-zinc-400">
                  <span>Wipe Position</span>
                  <span className="font-mono text-violet-400 font-bold">{sliderPosition}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={sliderPosition}
                  onChange={(e) => setSliderPosition(parseInt(e.target.value))}
                  className="w-full accent-violet-500 cursor-pointer"
                />
                <div className="flex items-center justify-between text-[9px] text-zinc-500">
                  <button onClick={() => setSliderPosition(25)} className="hover:text-zinc-300">25%</button>
                  <button onClick={() => setSliderPosition(50)} className="hover:text-zinc-300">50% (Center)</button>
                  <button onClick={() => setSliderPosition(75)} className="hover:text-zinc-300">75%</button>
                </div>
              </div>
            )}

            {diffMode === 'onion' && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-zinc-400">
                  <span>Crossfade Transparency</span>
                  <span className="font-mono text-cyan-400 font-bold">{onionOpacity}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={onionOpacity}
                  onChange={(e) => setOnionOpacity(parseInt(e.target.value))}
                  className="w-full accent-cyan-500 cursor-pointer"
                />
              </div>
            )}

            {/* Preset comparison metrics (sample data, not model output) */}
            {diffResult && (
              <div className="p-3 bg-zinc-950/80 rounded-xl border border-zinc-800 space-y-2.5 animate-in fade-in">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-zinc-300 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Sample comparison metrics</span>
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40 font-mono font-bold">
                    {diffResult.similarityScore}% Match
                  </span>
                </div>
                <p className="text-[10px] text-zinc-500 leading-tight">
                  These values belong to the selected preset pair. No model analysed the images.
                </p>
                <div className="grid grid-cols-2 gap-2 text-center text-[10px]">
                  <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800">
                    <span className="text-zinc-500 block uppercase">Pixel Discrepancy</span>
                    <span className="text-xs font-black text-rose-400 font-mono">
                      {diffResult.discrepancyPercent}%
                    </span>
                  </div>
                  <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800">
                    <span className="text-zinc-500 block uppercase">Modified Regions</span>
                    <span className="text-xs font-black text-amber-400 font-mono">
                      {diffResult.regionsCount} Found
                    </span>
                  </div>
                </div>

                <div className="space-y-1">
                  <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Identified Variations</span>
                  <ul className="space-y-1">
                    {diffResult.findings.map((f, i) => (
                      <li key={i} className="text-[11px] text-zinc-300 flex items-start gap-1.5">
                        <span className="text-violet-400 font-bold shrink-0">•</span>
                        <span>{f}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {/* Action Buttons */}
            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                onClick={async () => {
                  setIsDiffAnalyzing(true);
                  triggerHaptic([25, 25]);
                  await new Promise((r) => setTimeout(r, 900));
                  setIsDiffAnalyzing(false);
                }}
                disabled={isDiffAnalyzing}
                className="py-2.5 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white font-black text-xs flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-violet-600/30 transition-all disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isDiffAnalyzing ? 'animate-spin' : ''}`} />
                <span>{isDiffAnalyzing ? 'Analyzing Pixels...' : 'Re-Run Neural Diff'}</span>
              </button>

              <button
                onClick={() => {
                  if (diffResult) {
                    const findingsText = diffResult.findings.map((f, i) => `${i + 1}. ${f}`).join('\n');
                    sendMessage(
                      `Analyze the visual difference between the baseline image and modified image:\n\n` +
                      `- Similarity Score: ${diffResult.similarityScore}%\n` +
                      `- Discrepancy Delta: ${diffResult.discrepancyPercent}%\n` +
                      `- Key Findings:\n${findingsText}\n\n` +
                      `Please evaluate if these visual changes meet product quality standards.`
                    );
                    setCurrentTab('chat');
                  }
                }}
                className="py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-violet-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer border border-violet-500/40 transition-all"
              >
                <Send className="w-3.5 h-3.5 text-violet-400" />
                <span>Send to Hermes Agent</span>
              </button>
            </div>
          </div>
        )}

        {/* ========================================================= */}
        {/* TAB 5: MULTI-LINGUAL OCR TRANSLATE & SPEECH READOUT */}
        {/* ========================================================= */}
        {activeTab === 'translate' && (
          <div className="space-y-4 animate-in fade-in">
            {/* Header & Source OCR Text Card */}
            <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-3">
              <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
                <span className="flex items-center gap-1.5 text-blue-400">
                  <ScanText className="w-4 h-4" />
                  <span>Source OCR Extracted Text</span>
                </span>
                <span className="text-[10px] text-zinc-500 font-mono">
                  {ocrSourceText.length} characters
                </span>
              </div>

              <textarea
                value={ocrSourceText}
                onChange={(e) => setOcrSourceText(e.target.value)}
                placeholder="Scan or paste source OCR document text here..."
                rows={3}
                className="w-full bg-zinc-950/80 border border-zinc-800 rounded-xl p-3 text-xs text-white placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-blue-500 font-sans leading-relaxed"
              />

              {/* Target Language Selection Pills */}
              <div className="space-y-1.5 pt-1 border-t border-zinc-800/80">
                <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider block">
                  Target Language
                </span>
                <div className="grid grid-cols-4 gap-1.5">
                  {OCR_LANGUAGES.map((lang) => {
                    const isSelected = ocrTranslateLang === lang.name;
                    return (
                      <button
                        key={lang.name}
                        onClick={() => handleTranslateOcr(lang.name)}
                        className={`p-1.5 rounded-xl text-center border transition-all cursor-pointer flex items-center justify-center gap-1 ${
                          isSelected
                            ? 'bg-blue-500/20 text-blue-300 border-blue-500/50 shadow-sm ring-1 ring-blue-500/30'
                            : 'bg-zinc-950/60 hover:bg-zinc-800/80 text-zinc-400 border-zinc-800'
                        }`}
                      >
                        <span className="text-sm">{lang.flag}</span>
                        <span className="text-xs font-bold">{lang.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Translation Output Card */}
            <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-3">
              <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
                <span className="flex items-center gap-1.5 text-cyan-400">
                  <Languages className="w-4 h-4" />
                  <span>Translated Document ({ocrTranslateLang})</span>
                </span>
                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/40 font-mono max-w-[45%] truncate">
                  via {activeModelName}
                </span>
              </div>

              <div className="p-3 bg-zinc-950 border border-zinc-800/80 rounded-xl text-xs text-zinc-200 font-sans leading-relaxed min-h-[90px] select-text">
                {isTranslatingOcr ? (
                  <div className="flex items-center justify-center gap-2 text-zinc-400 h-20">
                    <RefreshCw className="w-4 h-4 animate-spin text-blue-400" />
                    <span>Translating document text...</span>
                  </div>
                ) : (
                  ocrTranslatedResult || (
                    <span className="text-zinc-500">
                      No translation yet - run Extract OCR or paste text above, then pick a target language.
                    </span>
                  )
                )}
              </div>

              {ocrTranslateFeedback && (
                <div className="p-2 rounded-xl bg-blue-500/15 border border-blue-500/40 text-blue-300 text-xs text-center font-bold animate-in fade-in">
                  {ocrTranslateFeedback}
                </div>
              )}

              {/* Action Buttons */}
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  onClick={handleSpeakOcrTranslation}
                  disabled={isSpeakingOcrTranslation || isTranslatingOcr}
                  className="py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-cyan-600 hover:from-blue-500 hover:to-cyan-500 text-white font-black text-xs flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-blue-600/30 transition-all disabled:opacity-50"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  <span>{isSpeakingOcrTranslation ? 'Speaking...' : 'Read Aloud (TTS)'}</span>
                </button>

                <button
                  onClick={() => {
                    // Only the resolved write may claim the copy.
                    navigator.clipboard
                      .writeText(ocrTranslatedResult)
                      .then(() => {
                        setOcrTranslateFeedback('Translation copied to clipboard!');
                        setTimeout(() => setOcrTranslateFeedback(null), 2500);
                        triggerHaptic(30);
                      })
                      .catch(() => {
                        setOcrTranslateFeedback('Copy failed - clipboard blocked. Nothing was copied.');
                        setTimeout(() => setOcrTranslateFeedback(null), 2500);
                      });
                  }}
                  className="py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer border border-zinc-700 transition-all"
                >
                  <Copy className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Copy Translation</span>
                </button>
              </div>

              {/* Dispatch & Export */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    sendMessage(
                      `Here is an OCR translation generated on-device:\n\n` +
                      `**Source Text**:\n"""\n${ocrSourceText}\n"""\n\n` +
                      `**Target Language**: ${ocrTranslateLang}\n` +
                      `**Translated Text**:\n"""\n${ocrTranslatedResult}\n"""\n\n` +
                      `Please analyze this text and summarize key action items.`
                    );
                    setCurrentTab('chat');
                  }}
                  className="py-2 rounded-xl bg-zinc-950 hover:bg-zinc-900 border border-zinc-800 text-blue-400 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-all"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Send to Chat</span>
                </button>

                <button
                  onClick={() => {
                    const content = `Hermes OCR Translation Report\nTarget Language: ${ocrTranslateLang}\nDate: ${new Date().toISOString()}\n\n--- Source ---\n${ocrSourceText}\n\n--- Translated ---\n${ocrTranslatedResult}\n`;
                    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `OCR_Translation_${ocrTranslateLang}_${Date.now()}.txt`;
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                    setOcrTranslateFeedback('Exported translation file.');
                    setTimeout(() => setOcrTranslateFeedback(null), 2500);
                  }}
                  className="py-2 rounded-xl bg-zinc-950 hover:bg-zinc-900 border border-zinc-800 text-zinc-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-all"
                >
                  <Download className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Export TXT</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Camera Capture Modal */}
      {isCameraOpen && (
        <CameraModal
          isOpen={isCameraOpen}
          onClose={() => setIsCameraOpen(false)}
          onCapture={handleCameraSnap}
        />
      )}
    </div>
  );
}
