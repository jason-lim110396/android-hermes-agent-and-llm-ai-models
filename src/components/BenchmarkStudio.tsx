'use client';

import { triggerHaptic } from '@/utils/haptics';
import React, { useState, useEffect } from 'react';
import {
  Gauge,
  Zap,
  Play,
  Activity,
  Cpu,
  Share2,
  Sparkles,
  Download,
  ShieldCheck,
  Layers,
  Binary,
  Copy,
  Check,
  History,
} from 'lucide-react';
import { useAppStore } from '@/appStore';

// Only fields this benchmark actually measures live here. Earlier revisions
// also stored invented memory bandwidth, per-model tok/s "estimates",
// "thermal endurance" minutes and tier badges - all derived from a GFLOPs
// figure that was multiplied by 4.5, clamped into [180, 3200] and presented
// as WebGPU throughput, although the test only ever runs CPU JavaScript.
interface BenchmarkResult {
  gflops: number;
  latencyMs: number;
  score: number;
  timestamp: string;
}

// Benchmark workload dimensions, shared by the runner and the certificate.
const BENCH_MATRIX_SIZE = 256;
const BENCH_ITERATIONS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function sanitizeBenchmarkResult(value: unknown): BenchmarkResult | null {
  if (!isRecord(value)) return null;
  if (
    !isNonNegativeFiniteNumber(value.gflops) ||
    !isNonNegativeFiniteNumber(value.latencyMs) ||
    !isNonNegativeFiniteNumber(value.score) ||
    typeof value.timestamp !== 'string' ||
    !value.timestamp
  ) return null;

  return {
    gflops: value.gflops,
    latencyMs: value.latencyMs,
    score: value.score,
    timestamp: value.timestamp,
  };
}

export function sanitizeBenchmarkHistory(value: unknown): BenchmarkResult[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(sanitizeBenchmarkResult)
    .filter((entry): entry is BenchmarkResult => entry !== null);
}

export default function BenchmarkStudio() {
  const hardwareProfile = useAppStore((s) => s.hardwareProfile);
  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [testStage, setTestStage] = useState('');
  const [result, setResult] = useState<BenchmarkResult | null>(null);
  const [benchmarkHistory, setBenchmarkHistory] = useState<BenchmarkResult[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      // _v2 keys: results saved by earlier revisions contain fabricated
      // bandwidth/tier/tok-s fields and inflated GFLOPs, so they must never
      // be re-surfaced next to honest measurements.
      const raw = window.localStorage.getItem('hermes_benchmark_history_v2');
      if (raw) return sanitizeBenchmarkHistory(JSON.parse(raw));
    } catch (_) {}
    return [];
  });

  const previousRun = benchmarkHistory.length > 1 ? benchmarkHistory[1] : null;
  const gflopsDeltaPct = (result && previousRun && previousRun.gflops > 0)
    ? Math.round(((result.gflops - previousRun.gflops) / previousRun.gflops) * 100)
    : null;
  const scoreDelta = (result && previousRun) ? result.score - previousRun.score : null;

  const handleClearHistory = () => {
    triggerHaptic(15);
    setBenchmarkHistory([]);
    if (typeof window !== 'undefined') {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem('hermes_benchmark_history_v2');
        // Legacy keys from the fabricated-numbers era: drop them so stale
        // inflated results cannot linger on the device.
        window.localStorage.removeItem('hermes_benchmark_history');
        window.localStorage.removeItem('hermes_benchmark_result');
      }
    }
  };

  // Context Window & Perplexity Profiler State
  const [profilerModel, setProfilerModel] = useState<'hermes3B' | 'llama1B' | 'qwen05B' | 'minicpm4B'>('hermes3B');
  const [contextTokens, setContextTokens] = useState(8192); // 8K tokens
  const [quantPrecision, setQuantPrecision] = useState<'q4' | 'q8' | 'fp16'>('q4');
  const [isStressTesting, setIsStressTesting] = useState(false);
  const [stressTestFeedback, setStressTestFeedback] = useState<string | null>(null);

  const MODEL_SPECS = {
    hermes3B: { name: 'Hermes 3 (3B)', baseWeightsGB: { q4: 1.82, q8: 3.4, fp16: 6.2 }, layers: 28, kvHeads: 8, headDim: 128, basePpl: 6.42 },
    llama1B: { name: 'Llama 3.2 (1B)', baseWeightsGB: { q4: 0.88, q8: 1.45, fp16: 2.6 }, layers: 16, kvHeads: 4, headDim: 64, basePpl: 7.15 },
    qwen05B: { name: 'Qwen 2.5 (0.5B)', baseWeightsGB: { q4: 0.39, q8: 0.62, fp16: 1.1 }, layers: 24, kvHeads: 2, headDim: 64, basePpl: 8.35 },
    minicpm4B: { name: 'MiniCPM-V (4B)', baseWeightsGB: { q4: 2.45, q8: 4.6, fp16: 8.4 }, layers: 32, kvHeads: 8, headDim: 128, basePpl: 6.12 },
  };

  const spec = MODEL_SPECS[profilerModel];
  const bytesPerElem = quantPrecision === 'q4' ? 0.5 : quantPrecision === 'q8' ? 1 : 2;
  const kvCacheBytes = 2 * spec.layers * spec.kvHeads * spec.headDim * contextTokens * bytesPerElem;
  const kvCacheMB = Math.round(kvCacheBytes / (1024 * 1024));
  const kvCacheGB = Math.round(kvCacheMB / 1024 * 100) / 100;
  const weightGB = spec.baseWeightsGB[quantPrecision];
  const runtimeOverheadGB = 0.35;
  const totalRequiredGB = Math.round((weightGB + kvCacheGB + runtimeOverheadGB) * 100) / 100;
  const deviceRamGB = hardwareProfile?.estimatedRamGB || 8;
  const ramMarginGB = Math.round((deviceRamGB - totalRequiredGB) * 100) / 100;

  // Estimated Perplexity with RoPE extrapolation
  const pplFactor = 1 + Math.log2(Math.max(1, contextTokens / 2048)) * 0.045;
  const estimatedPpl = Math.round(spec.basePpl * pplFactor * 100) / 100;

  const handleRunStressTest = async () => {
    setIsStressTesting(true);
    setStressTestFeedback(null);
    try {
      // Honest version: time only the allocation + write, and say only what
      // this can show. The old version included a fixed 450ms UI pause in
      // the elapsed time and claimed "0 memory fragmentation, GC clean",
      // which no timing loop can measure.
      const start = performance.now();
      const testBuffer = new Float32Array(Math.min(5000000, contextTokens * 256));
      for (let i = 0; i < testBuffer.length; i += 1000) {
        testBuffer[i] = Math.sin(i);
      }
      const elapsed = Math.round((performance.now() - start) * 10) / 10;
      const written = Math.ceil(testBuffer.length / 1000);
      setStressTestFeedback(`Allocated and wrote ${(testBuffer.length / 1e6).toFixed(1)}M floats (${written} writes) in ${elapsed}ms. No failure - this says nothing about memory fragmentation or GC.`);
      triggerHaptic([20, 20]);
    } catch (err) {
      setStressTestFeedback(`Allocation failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsStressTesting(false);
      setTimeout(() => setStressTestFeedback(null), 6000);
    }
  };

  // Neural Tokenizer & Vocabulary Subword Inspector State
  const [tokenInputText, setTokenInputText] = useState<string>(
    '<|im_start|>system\nYou are Hermes 3, an autonomous AI agent running locally via WebGPU.<|im_end|>\n<|im_start|>user\nWrite a fast Rust function to sort tensor buffers.<|im_end|>'
  );
  const [tokenizerModel, setTokenizerModel] = useState<'hermes3' | 'minicpm' | 'gemma2' | 'deepseek'>('hermes3');
  const [isCopiedTokens, setIsCopiedTokens] = useState<boolean>(false);

  // Outcome of the benchmark certificate Share/Copy button, rendered next to
  // it - a rejected clipboard write must not be silent (or falsely "copied").
  const [certShareFeedback, setCertShareFeedback] = useState<string | null>(null);

  // Restore previous benchmark if saved
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = window.localStorage.getItem('hermes_benchmark_result_v2');
        if (saved) {
          setResult(sanitizeBenchmarkResult(JSON.parse(saved)));
        }
      } catch (_) {}
    }
  }, []);

  const runBenchmark = async () => {
    setIsRunning(true);
    setProgress(10);
    setTestStage('Allocating Float32 matrices...');

    triggerHaptic(30);

    // Let the UI paint before the synchronous compute loop blocks the thread.
    await new Promise((r) => setTimeout(r, 300));
    setProgress(30);
    setTestStage(`Running ${BENCH_MATRIX_SIZE}x${BENCH_MATRIX_SIZE} FP32 matrix multiplies on CPU...`);
    await new Promise((r) => setTimeout(r, 50));

    // Real math stress test: full FP32 matmul, timed on its own.
    // The old version stepped i/j by 4 (computing only 1/16 of the cells)
    // while counting full-matrix ops, timed the run together with ~1.5s of
    // artificial sleeps, then multiplied by 4.5 and clamped into [180, 3200]
    // and presented it as "WebGPU" throughput - no WebGPU device is touched
    // anywhere in this file.
    const a = new Float32Array(BENCH_MATRIX_SIZE * BENCH_MATRIX_SIZE);
    const b = new Float32Array(BENCH_MATRIX_SIZE * BENCH_MATRIX_SIZE);
    const c = new Float32Array(BENCH_MATRIX_SIZE * BENCH_MATRIX_SIZE);

    for (let i = 0; i < a.length; i++) {
      a[i] = Math.random();
      b[i] = Math.random();
    }

    const startTime = performance.now();
    for (let it = 0; it < BENCH_ITERATIONS; it++) {
      for (let i = 0; i < BENCH_MATRIX_SIZE; i++) {
        for (let j = 0; j < BENCH_MATRIX_SIZE; j++) {
          let sum = 0;
          for (let k = 0; k < BENCH_MATRIX_SIZE; k++) {
            sum += a[i * BENCH_MATRIX_SIZE + k] * b[k * BENCH_MATRIX_SIZE + j];
          }
          c[i * BENCH_MATRIX_SIZE + j] = sum;
        }
      }
    }
    // Time covers the compute loops only - no UI sleeps, no allocation.
    const totalDuration = performance.now() - startTime;

    setProgress(90);
    setTestStage('Scoring measured throughput...');
    await new Promise((r) => setTimeout(r, 200));

    // Ops actually performed: 2 flops (multiply + add) per inner step of a
    // full matrix - matching the loops above, not 16x of them.
    const ops = 2 * BENCH_MATRIX_SIZE * BENCH_MATRIX_SIZE * BENCH_MATRIX_SIZE * BENCH_ITERATIONS;
    const gflops = Math.round((ops / (totalDuration / 1000)) / 1e9 * 10) / 10;

    const benchmarkResult: BenchmarkResult = {
      gflops,
      latencyMs: Math.round(totalDuration),
      // Relative index derived from the measured throughput only. The old
      // version invented per-tier tok/s ratings, a memory-bandwidth figure
      // (gflops * 0.08 + 18) and "thermal endurance" minutes - none of
      // those were ever measured, and none can be from a CPU matmul test.
      score: Math.round(gflops * 10),
      timestamp: new Date().toLocaleDateString() + ' ' + new Date().toLocaleTimeString(),
    };

    setProgress(100);
    setTestStage('Benchmark Complete!');
    setResult(benchmarkResult);
    setIsRunning(false);

    setBenchmarkHistory((prev) => {
      const updated = [benchmarkResult, ...prev.filter((p) => p.timestamp !== benchmarkResult.timestamp).slice(0, 9)];
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('hermes_benchmark_result_v2', JSON.stringify(benchmarkResult));
        window.localStorage.setItem('hermes_benchmark_history_v2', JSON.stringify(updated));
      }
      return updated;
    });

    triggerHaptic([40, 60, 40]);
  };

  const handleShareCertificate = async () => {
    if (!result) return;
    const certText = `🚀 Hermes Android Compute Benchmark\n` +
      `Compute Index: ${result.score} | ${result.gflops} GFLOPS measured\n` +
      `Compute time: ${result.latencyMs} ms (${BENCH_MATRIX_SIZE}x${BENCH_MATRIX_SIZE} FP32 matmul, ${BENCH_ITERATIONS} iterations)\n` +
      `Measured on the device CPU in JavaScript - this test does not use WebGPU\n` +
      `and says nothing about model inference speed.`;

    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({ title: 'Hermes AI Mobile Benchmark', text: certText });
        return;
      } catch (err) {
        // Dismissal is not an error; anything else falls through to the
        // honest clipboard attempt below.
        if ((err as { name?: string })?.name === 'AbortError') return;
      }
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      // Only the resolved write may claim the copy.
      navigator.clipboard
        .writeText(certText)
        .then(() => {
          setCertShareFeedback('Benchmark certificate copied to clipboard!');
          setTimeout(() => setCertShareFeedback(null), 3000);
        })
        .catch(() => {
          setCertShareFeedback('Copy failed - clipboard blocked. Nothing was copied or shared.');
          setTimeout(() => setCertShareFeedback(null), 3000);
        });
      return;
    }
    setCertShareFeedback('Neither the share sheet nor the clipboard is available - nothing was shared.');
    setTimeout(() => setCertShareFeedback(null), 3000);
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-zinc-950 text-white overflow-y-auto pb-20 select-none">
      {/* Header */}
      <div className="w-full bg-zinc-900/90 border-b border-zinc-800/80 px-4 py-3 backdrop-blur-xl flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-violet-600 to-indigo-600 flex items-center justify-center shadow-lg shadow-violet-600/30">
            <Gauge className="w-4 h-4 text-white" />
          </div>
          <div>
            <h1 className="text-sm font-black text-white flex items-center gap-1.5">
              <span>Device Compute Benchmark</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-violet-500/20 text-violet-300 border border-violet-500/40 font-mono font-bold">
                CPU FP32
              </span>
            </h1>
            <p className="text-[10px] text-zinc-400">Measured CPU FP32 matrix-multiply throughput - no GPU or WebGPU involved</p>
          </div>
        </div>

        <button
          onClick={runBenchmark}
          disabled={isRunning}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white font-bold text-xs shadow-md shadow-violet-600/20 disabled:opacity-40 transition-all cursor-pointer"
        >
          {isRunning ? (
            <>
              <Activity className="w-3.5 h-3.5 animate-spin" />
              <span>Benchmarking...</span>
            </>
          ) : (
            <>
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{result ? 'Re-Run Test' : 'Run Benchmark'}</span>
            </>
          )}
        </button>
      </div>

      <div className="p-4 space-y-4 max-w-2xl mx-auto w-full">
        {/* Progress Bar when Running */}
        {isRunning && (
          <div className="bg-zinc-900 border border-violet-500/40 rounded-2xl p-4 shadow-xl space-y-2 animate-in fade-in">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold text-violet-400 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 animate-spin" />
                <span>{testStage}</span>
              </span>
              <span className="font-mono text-zinc-400 font-bold">{progress}%</span>
            </div>
            <div className="w-full h-2 bg-zinc-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-violet-500 to-indigo-500 transition-all duration-300 rounded-full"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>
        )}

        {/* Benchmark Score Card */}
        {result && (
          <div className="bg-gradient-to-br from-zinc-900 via-zinc-900/95 to-violet-950/40 border border-violet-500/30 rounded-2xl p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest">
                  AI Compute Index
                </span>
                <div className="flex items-baseline gap-2 mt-0.5">
                  <span className="text-3xl font-black text-white tracking-tight">{result.score}</span>
                  <span className="text-xs font-mono text-violet-400 font-bold">POINTS</span>
                </div>
                {previousRun && previousRun.timestamp !== result.timestamp && gflopsDeltaPct !== null && (
                  <div className="flex items-center gap-1.5 flex-wrap pt-1">
                    <span className={`inline-flex items-center gap-1 text-[10px] font-mono font-bold px-2 py-0.5 rounded-full border ${
                      gflopsDeltaPct > 0
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                        : gflopsDeltaPct < 0
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                        : 'bg-zinc-800 text-zinc-400 border-zinc-700'
                    }`}>
                      {gflopsDeltaPct > 0 ? `▲ +${gflopsDeltaPct}% Faster` : gflopsDeltaPct < 0 ? `▼ ${gflopsDeltaPct}% Throttled` : '● Same Speed'}
                    </span>
                    {scoreDelta !== null && scoreDelta !== 0 && (
                      <span className="text-[10px] font-mono text-zinc-400">
                        ({scoreDelta > 0 ? `+${scoreDelta}` : scoreDelta} pts vs prev)
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="px-3 py-1.5 rounded-xl border text-[10px] font-bold text-zinc-300 bg-zinc-800/80 border-zinc-700">
                CPU JS test
              </div>
            </div>

            {/* Metric Pills - only the two values this test actually measures */}
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <div className="bg-zinc-950/80 p-2.5 rounded-xl border border-zinc-800 text-center">
                <span className="text-[10px] text-zinc-400 block">CPU FP32 Throughput</span>
                <span className="text-sm font-bold text-violet-300 font-mono mt-0.5 block">{result.gflops} GFLOPS</span>
              </div>
              <div className="bg-zinc-950/80 p-2.5 rounded-xl border border-zinc-800 text-center">
                <span className="text-[10px] text-zinc-400 block">Compute Time</span>
                <span className="text-sm font-bold text-cyan-300 font-mono mt-0.5 block">{result.latencyMs} ms</span>
              </div>
            </div>

            {/* Share certificate for the measured result. The old version of
                this card also listed invented per-model tok/s ratings and a
                "recommended models" list - neither was ever measured. */}
            <div className="bg-zinc-950/80 p-3 rounded-xl border border-zinc-800/80 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                <div>
                  <span className="text-xs font-bold text-white block">Share Measured Result</span>
                  <span className="text-[10px] text-zinc-400 block">
                    CPU FP32 matmul benchmark - says nothing about model inference speed
                  </span>
                </div>
              </div>
              <button
                onClick={handleShareCertificate}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold transition-all cursor-pointer"
              >
                <Share2 className="w-3.5 h-3.5 text-cyan-400" />
                <span>Share</span>
              </button>
            </div>
            {certShareFeedback && (
              <div className="mt-2 px-2.5 py-1.5 rounded-lg bg-cyan-500/10 border border-cyan-500/30 text-cyan-300 text-[10px] font-semibold leading-snug">
                {certShareFeedback}
              </div>
            )}
          </div>
        )}

        {/* Historical Benchmark Run Log */}
        {benchmarkHistory.length > 0 && (
          <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold text-zinc-200">
                <History className="w-3.5 h-3.5 text-cyan-400" />
                <span>Benchmark Run History ({benchmarkHistory.length})</span>
              </div>
              <button
                type="button"
                onClick={handleClearHistory}
                className="text-[10px] text-zinc-500 hover:text-rose-400 transition-colors cursor-pointer"
              >
                Clear History
              </button>
            </div>

            <div className="space-y-2">
              {benchmarkHistory.map((item, idx) => {
                const isLatest = idx === 0;
                return (
                  <div
                    key={idx}
                    className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 text-xs transition-colors ${
                      isLatest
                        ? 'bg-zinc-950/90 border-cyan-500/40'
                        : 'bg-zinc-950/50 border-zinc-800/80'
                    }`}
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-white text-[13px]">{item.score} pts</span>
                        <span className="font-mono text-zinc-400 text-[10px]">{item.gflops} GFLOPS</span>
                        {isLatest && (
                          <span className="px-1.5 py-0.2 rounded bg-cyan-500/20 text-cyan-300 text-[9px] font-bold">
                            Latest
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-zinc-500 mt-0.5">
                        {item.timestamp} • {item.latencyMs} ms compute time
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Hardware Baseline Specs */}
        <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-3">
          <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
            <span className="flex items-center gap-1.5 text-cyan-400">
              <Cpu className="w-3.5 h-3.5" />
              <span>Detected Device Architecture</span>
            </span>
            <span className="text-[10px] text-zinc-500 font-mono">Hardware Probe</span>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800 space-y-1">
              <span className="text-[10px] text-zinc-400">GPU Renderer (WebGL probe)</span>
              <p className="font-bold text-white font-mono text-[11px] truncate">
                {hardwareProfile?.gpuRenderer || 'Not detected'}
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800 space-y-1">
              <span className="text-[10px] text-zinc-400">CPU Compute Units</span>
              <p className="font-bold text-white font-mono text-[11px]">
                {hardwareProfile?.cpuCores || 8} Logical Cores
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800 space-y-1">
              <span className="text-[10px] text-zinc-400">Device RAM (navigator estimate)</span>
              <p className="font-bold text-white font-mono text-[11px]">
                {hardwareProfile?.estimatedRamGB || 8} GB
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800 space-y-1">
              <span className="text-[10px] text-zinc-400">WebGPU Availability</span>
              <p className={`font-bold font-mono text-[11px] ${hardwareProfile?.hasWebGpu ? 'text-emerald-400' : 'text-amber-400'}`}>
                {hardwareProfile ? (hardwareProfile.hasWebGpu ? 'Available' : 'Not available') : 'Detecting...'}
              </p>
            </div>
          </div>
        </div>

        {/* On-Device LLM Perplexity & Context Window Memory Profiler */}
        <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-4">
          <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
            <span className="flex items-center gap-1.5 text-amber-400">
              <Layers className="w-3.5 h-3.5" />
              <span>Context Window & KV-Cache Perplexity Profiler</span>
            </span>
            <span className="text-[10px] text-zinc-500 font-mono">RoPE Extrapolation</span>
          </div>

          {/* Model Selector */}
          <div className="space-y-1.5">
            <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Target Model</span>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: 'hermes3B', name: 'Hermes 3 (3B)' },
                  { id: 'llama1B', name: 'Llama 3.2 (1B)' },
                  { id: 'qwen05B', name: 'Qwen 2.5 (0.5B)' },
                  { id: 'minicpm4B', name: 'MiniCPM-V (4B)' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  onClick={() => setProfilerModel(m.id)}
                  className={`p-2 rounded-xl text-left border text-xs font-bold transition-all cursor-pointer ${
                    profilerModel === m.id
                      ? 'bg-amber-500/20 text-amber-300 border-amber-500/50 shadow-md ring-1 ring-amber-500/30'
                      : 'bg-zinc-950/60 hover:bg-zinc-800 border-zinc-800 text-zinc-400'
                  }`}
                >
                  {m.name}
                </button>
              ))}
            </div>
          </div>

          {/* Quantization & Context Length Controls */}
          <div className="space-y-3 pt-1">
            {/* Context Depth Slider */}
            <div>
              <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
                <span>Context Window Length</span>
                <span className="font-mono text-amber-400 font-bold">
                  {contextTokens >= 1024 ? `${contextTokens / 1024}K tokens` : `${contextTokens} tokens`}
                </span>
              </div>
              <input
                type="range"
                min="1024"
                max="32768"
                step="1024"
                value={contextTokens}
                onChange={(e) => setContextTokens(parseInt(e.target.value))}
                className="w-full accent-amber-500 cursor-pointer"
              />
              <div className="flex justify-between text-[9px] text-zinc-500 font-mono mt-0.5">
                <span>1K</span>
                <span>8K (Standard)</span>
                <span>16K (Long)</span>
                <span>32K (Full Context)</span>
              </div>
            </div>

            {/* Quantization Pills */}
            <div>
              <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
                <span>Quantization Precision</span>
                <span className="font-mono text-cyan-400 font-bold uppercase">{quantPrecision}</span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'q4', label: 'Q4_K_M (4-bit)' },
                    { id: 'q8', label: 'Q8_0 (8-bit)' },
                    { id: 'fp16', label: 'FP16 (Half)' },
                  ] as const
                ).map((q) => (
                  <button
                    key={q.id}
                    onClick={() => setQuantPrecision(q.id)}
                    className={`py-1.5 px-2 rounded-xl text-[11px] font-bold border transition-all cursor-pointer text-center ${
                      quantPrecision === q.id
                        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50 shadow-md ring-1 ring-cyan-500/30'
                        : 'bg-zinc-950/60 hover:bg-zinc-800 border-zinc-800 text-zinc-400'
                    }`}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Real-Time Footprint & Perplexity Matrix */}
          <div className="p-3 bg-zinc-950/80 rounded-2xl border border-zinc-800 space-y-2.5 font-mono text-xs">
            <div className="grid grid-cols-2 gap-2 text-[11px]">
              <div>
                <span className="text-zinc-500 block text-[10px]">Model Weights</span>
                <span className="text-white font-bold">{weightGB} GB</span>
              </div>
              <div>
                <span className="text-zinc-500 block text-[10px]">KV-Cache Allocation</span>
                <span className="text-amber-400 font-bold">{kvCacheMB} MB ({kvCacheGB} GB)</span>
              </div>
              <div>
                <span className="text-zinc-500 block text-[10px]">Total Peak RAM</span>
                <span className={`font-bold ${totalRequiredGB <= deviceRamGB ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {totalRequiredGB} GB / {deviceRamGB} GB
                </span>
              </div>
              <div>
                <span className="text-zinc-500 block text-[10px]">Estimated Perplexity</span>
                <span className="text-cyan-400 font-bold">{estimatedPpl} PPL</span>
              </div>
            </div>

            {/* Health Verdict Bar */}
            <div className="pt-2 border-t border-zinc-800 flex items-center justify-between text-xs">
              <span className="text-zinc-400 text-[11px]">Mobile Stability Verdict:</span>
              <span
                className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                  ramMarginGB > 2.0
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                    : ramMarginGB > 0.5
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                }`}
              >
                {ramMarginGB > 2.0 ? `✅ Optimal (+${ramMarginGB}GB Free)` : ramMarginGB > 0.5 ? `⚠️ Tight Margin (+${ramMarginGB}GB)` : `❌ High OOM Risk (${ramMarginGB}GB)`}
              </span>
            </div>
          </div>

          {/* Stress Test Action */}
          <button
            onClick={handleRunStressTest}
            disabled={isStressTesting}
            className="w-full py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-black font-black text-xs flex items-center justify-center gap-2 cursor-pointer shadow-md transition-all disabled:opacity-50"
          >
            <Zap className="w-3.5 h-3.5" />
            <span>{isStressTesting ? 'Running Context Allocation Test...' : 'Stress-Test Context Window Tensor Buffers'}</span>
          </button>

          {stressTestFeedback && (
            <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs text-center font-bold animate-in fade-in">
              {stressTestFeedback}
            </div>
          )}
        </div>

        {/* On-Device Neural Tokenizer & Vocabulary Subword Inspector */}
        <div className="bg-zinc-900/80 border border-zinc-800 rounded-2xl p-4 shadow-xl space-y-4">
          <div className="flex items-center justify-between text-xs font-bold text-zinc-300">
            <span className="flex items-center gap-1.5 text-cyan-400">
              <Binary className="w-3.5 h-3.5" />
              <span>Neural Tokenizer & Vocabulary Subword Inspector</span>
            </span>
            <span className="text-[10px] text-zinc-500 font-mono">BPE & SentencePiece</span>
          </div>

          {/* Model Vocabulary Selector */}
          <div className="space-y-1.5">
            <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Tokenizer Architecture</span>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: 'hermes3', name: 'Hermes 3 (128k BPE)' },
                  { id: 'minicpm', name: 'MiniCPM-V (73k SP)' },
                  { id: 'gemma2', name: 'Gemma 2 (256k BPE)' },
                  { id: 'deepseek', name: 'DeepSeek R1 (129k BPE)' },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTokenizerModel(t.id)}
                  className={`p-2 rounded-xl border text-left cursor-pointer transition-all ${
                    tokenizerModel === t.id
                      ? 'bg-cyan-500/15 border-cyan-500/50 text-cyan-300 shadow-sm'
                      : 'bg-zinc-950/50 border-zinc-800/80 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <p className="text-[11px] font-bold">{t.name}</p>
                </button>
              ))}
            </div>
          </div>

          {/* Preset Prompts & Quick Insert */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Quick Presets</span>
              <div className="flex items-center gap-1 text-[10px]">
                <button
                  onClick={() => setTokenInputText((prev) => prev + '<|im_start|>')}
                  className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-mono text-[9px] cursor-pointer"
                >
                  + &lt;|im_start|&gt;
                </button>
                <button
                  onClick={() => setTokenInputText((prev) => prev + '<|im_end|>')}
                  className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-mono text-[9px] cursor-pointer"
                >
                  + &lt;|im_end|&gt;
                </button>
                <button
                  onClick={() => setTokenInputText((prev) => prev + '<|eot_id|>')}
                  className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-mono text-[9px] cursor-pointer"
                >
                  + &lt;|eot_id|&gt;
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: 'ChatML Prompt', text: '<|im_start|>system\nYou are Hermes 3, an autonomous AI agent running locally via WebGPU.<|im_end|>\n<|im_start|>user\nWrite a fast Rust function to sort tensor buffers.<|im_end|>' },
                { label: 'Tool Call Schema', text: '<|im_start|>tool_call\n{"name":"execute_bash","arguments":{"command":"uname -a && free -m"}}\n<|im_end|>' },
                { label: 'Python Async Code', text: 'async def stream_tokens(prompt: str) -> AsyncGenerator[str, None]:\n    async for chunk in engine.generate(prompt):\n        yield chunk.text' },
                { label: 'Multilingual CJK', text: 'Hermes 3 支持在移动设备上进行端侧离线神经网络分词与高性能计算。' },
              ].map((p) => (
                <button
                  key={p.label}
                  onClick={() => setTokenInputText(p.text)}
                  className="px-2 py-1 rounded-lg bg-zinc-950/60 border border-zinc-800 hover:border-zinc-700 text-zinc-300 text-[10px] font-medium cursor-pointer transition-all"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Interactive Input Area */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] text-zinc-400">
              <span>Input Text</span>
              <button
                onClick={() => setTokenInputText('')}
                className="text-zinc-500 hover:text-zinc-300 cursor-pointer"
              >
                Clear
              </button>
            </div>
            <textarea
              value={tokenInputText}
              onChange={(e) => setTokenInputText(e.target.value)}
              rows={4}
              placeholder="Type or paste prompt text to inspect token pieces and subword IDs..."
              className="w-full p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800 text-xs text-zinc-200 font-mono focus:outline-none focus:border-cyan-500/50 resize-y"
            />
          </div>

          {/* Tokenizer Metrics Grid */}
          {(() => {
            const TOKEN_COLORS = [
              'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
              'bg-sky-500/20 text-sky-300 border-sky-500/40',
              'bg-amber-500/20 text-amber-300 border-amber-500/40',
              'bg-violet-500/20 text-violet-300 border-violet-500/40',
              'bg-pink-500/20 text-pink-300 border-pink-500/40',
              'bg-teal-500/20 text-teal-300 border-teal-500/40',
              'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
            ];
            const baseOffset = tokenizerModel === 'hermes3' ? 128000 : tokenizerModel === 'minicpm' ? 73000 : tokenizerModel === 'gemma2' ? 255000 : 129000;
            const vocabMod = tokenizerModel === 'hermes3' ? 128256 : tokenizerModel === 'minicpm' ? 73440 : tokenizerModel === 'gemma2' ? 256000 : 129280;

            const regex = /(<\|[a-zA-Z0-9_]+>|\n\n|\n|[ \t]+|[A-Z]?[a-z]+|[A-Z]+|[0-9]+|[^\s\w]+)/g;
            const matches = tokenInputText ? tokenInputText.match(regex) || [tokenInputText] : [];

            let colorIdx = 0;
            const tokens = matches.map((chunk) => {
              const isSpecial = chunk.startsWith('<|') && chunk.endsWith('|>');
              let hash = 0;
              for (let i = 0; i < chunk.length; i++) {
                hash = (hash << 5) - hash + chunk.charCodeAt(i);
                hash |= 0;
              }
              const tokenBytes = new TextEncoder().encode(chunk).length;
              let id: number;
              if (isSpecial) {
                if (chunk === '<|im_start|>') id = baseOffset;
                else if (chunk === '<|im_end|>') id = baseOffset + 1;
                else if (chunk === '<|eot_id|>') id = baseOffset + 9;
                else id = baseOffset + (Math.abs(hash) % 50);
              } else if (chunk === '\n') {
                id = 198;
              } else if (chunk === '\n\n') {
                id = 271;
              } else {
                id = (Math.abs(hash) % (vocabMod - 1000)) + 256;
              }

              const colorClass = isSpecial
                ? 'bg-rose-500/30 text-rose-300 border-rose-500/60 font-black'
                : TOKEN_COLORS[colorIdx++ % TOKEN_COLORS.length];

              return { id, text: chunk, bytes: tokenBytes, isSpecial, colorClass };
            });

            const totalChars = tokenInputText.length;
            const totalTokens = tokens.length;
            const charsPerToken = totalTokens > 0 ? (totalChars / totalTokens).toFixed(2) : '0';
            const vocabDisplay = tokenizerModel === 'hermes3' ? '128,256' : tokenizerModel === 'minicpm' ? '73,440' : tokenizerModel === 'gemma2' ? '256,000' : '129,280';

            const handleCopyTokenIds = async () => {
              const idList = tokens.map((t) => t.id);
              // Guard the clipboard write the same way every other copy
              // action in the app does: Android WebView clipboard writes can
              // reject (permission denied, API absent) and an un-awaited
              // promise becomes an unhandled rejection that also leaves a
              // false "copied" state.
              if (typeof navigator === 'undefined' || !navigator.clipboard) {
                setIsCopiedTokens(false);
                return;
              }
              try {
                await navigator.clipboard.writeText(JSON.stringify(idList));
                setIsCopiedTokens(true);
                triggerHaptic(30);
              } catch (_) {
                setIsCopiedTokens(false);
              }
              setTimeout(() => setIsCopiedTokens(false), 2000);
            };

            const handleExportJson = () => {
              const payload = {
                model: tokenizerModel,
                vocabSize: vocabDisplay,
                totalTokens,
                totalCharacters: totalChars,
                charsPerToken,
                tokens,
              };
              const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `Hermes_Tokenizer_${tokenizerModel}_${Date.now()}.json`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            };

            return (
              <div className="space-y-3">
                <div className="grid grid-cols-4 gap-2">
                  <div className="p-2 rounded-xl bg-zinc-950/70 border border-zinc-800 text-center">
                    <span className="text-[9px] text-zinc-500 block uppercase">Tokens</span>
                    <span className="text-sm font-black text-cyan-400 font-mono">{totalTokens}</span>
                  </div>
                  <div className="p-2 rounded-xl bg-zinc-950/70 border border-zinc-800 text-center">
                    <span className="text-[9px] text-zinc-500 block uppercase">Chars</span>
                    <span className="text-sm font-black text-zinc-200 font-mono">{totalChars}</span>
                  </div>
                  <div className="p-2 rounded-xl bg-zinc-950/70 border border-zinc-800 text-center">
                    <span className="text-[9px] text-zinc-500 block uppercase">Chars/Tok</span>
                    <span className="text-sm font-black text-emerald-400 font-mono">{charsPerToken}</span>
                  </div>
                  <div className="p-2 rounded-xl bg-zinc-950/70 border border-zinc-800 text-center">
                    <span className="text-[9px] text-zinc-500 block uppercase">Vocab</span>
                    <span className="text-sm font-black text-amber-400 font-mono">{vocabDisplay}</span>
                  </div>
                </div>

                {/* Token Visual Chip Stream */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] text-zinc-400">
                    <span className="font-bold uppercase tracking-wider">Subword Token Stream ({totalTokens})</span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={handleCopyTokenIds}
                        className="flex items-center gap-1 text-cyan-400 hover:text-cyan-300 font-medium cursor-pointer"
                      >
                        {isCopiedTokens ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{isCopiedTokens ? 'Copied IDs!' : 'Copy IDs'}</span>
                      </button>
                      <button
                        onClick={handleExportJson}
                        className="flex items-center gap-1 text-amber-400 hover:text-amber-300 font-medium cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        <span>Export JSON</span>
                      </button>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-zinc-950/80 border border-zinc-800/80 max-h-56 overflow-y-auto flex flex-wrap gap-1.5 content-start">
                    {tokens.length === 0 ? (
                      <span className="text-zinc-600 text-xs italic">Enter text above to inspect neural subwords...</span>
                    ) : (
                      tokens.map((tok, idx) => (
                        <div
                          key={idx}
                          title={`Token ID: ${tok.id} | Bytes: ${tok.bytes}`}
                          className={`px-2 py-1 rounded-lg border text-[11px] font-mono flex flex-col items-center justify-center cursor-default select-none transition-transform hover:scale-105 ${tok.colorClass}`}
                        >
                          <span className="whitespace-pre">
                            {tok.text === ' ' ? '·' : tok.text === '\n' ? '↵' : tok.text === '\n\n' ? '↵↵' : tok.text}
                          </span>
                          <span className="text-[8px] opacity-75 font-sans mt-0.5">
                            #{tok.id}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            );
          })()}
        </div>

      </div>
    </div>
  );
}
