package com.boxhead.game;

import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.getcapacitor.BridgeActivity;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.lang.ref.WeakReference;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;

public class MainActivity extends BridgeActivity {

    /** Native boot screen shown until the web layer has painted its first frame. */
    private View bootScreen;
    /** Worst case: reveal even if the WebView never draws. */
    private static final long BOOT_SCREEN_TIMEOUT_MS = 4000L;
    /**
     * After the WebView has drawn, do not keep the overlay for much longer even
     * if the web ready signal is late: the drawn surface is already dark, so
     * this cannot show the old white frame, and a stalled JS bundle must not
     * leave the user staring at a splash.
     */
    private static final long DRAW_GRACE_MS = 800L;
    /** One short settle after ready() so the first content frame is presented. */
    private static final long READY_SETTLE_MS = 150L;
    private static WeakReference<MainActivity> liveActivity = new WeakReference<>(null);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable bootTimeout = () -> dismissBootScreen("timeout");
    private final Runnable drawGraceDismiss = () -> dismissBootScreen("draw+grace");
    private final Runnable readyDismiss = () -> dismissBootScreen("ready");
    private boolean webViewDrawn = false;
    private boolean contentReady = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // The share plugin needs a context for its persisted delivery record
        // before BridgeActivity.load() replays the launch intent.
        HermesShare.init(this);
        // Register BEFORE super.onCreate: the bridge (and the plugin header
        // injected into the WebView) is built during super.onCreate, so a
        // plugin added afterwards would be invisible to the web side.
        registerPlugin(HermesAppSettings.class);
        registerPlugin(HermesTTS.class);
        registerPlugin(HermesOCR.class);
        registerPlugin(HermesSTT.class);
        registerPlugin(HermesShare.class);
        registerPlugin(HermesBoot.class);
        super.onCreate(savedInstanceState);
        liveActivity = new WeakReference<>(this);
        // A share-sheet launch arrives as this activity's intent, not as a
        // launcher intent. Hand it to the share plugin before the web layer
        // asks for it, so the first getPendingText() finds the text.
        // BridgeActivity.load() already replayed this same object through
        // onNewIntent; the plugin handles each intent object once.
        HermesShare.handleIntent(getIntent(), true);
        normaliseShareIntent();

        // The Android system splash is gone as soon as the activity window is
        // drawn. The WebView surface can still be white for several seconds
        // after that, and a rotation was the only thing that forced it to
        // present. A dark native screen now covers that gap; it goes on the
        // web ready() signal, or 800ms after the WebView's first draw if that
        // signal is late, and each reveal invalidates the WebView so the
        // already-painted frame is actually composited.
        installBootScreen();
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView != null) {
            installIsolationHeaders(webView);
            webView.setBackgroundColor(Color.parseColor("#09090B"));
            // The renderer can paint without the screen being updated (the
            // old build showed white until a rotation). Dismiss on the
            // WebView's own first draw, then force one presented frame.
            webView.getViewTreeObserver().addOnDrawListener(new ViewTreeObserver.OnDrawListener() {
                @Override
                public void onDraw() {
                    if (webViewDrawn) return;
                    webViewDrawn = true;
                    mainHandler.post(() -> {
                        android.util.Log.i("HermesBoot", "WebView reported its first draw");
                        if (contentReady) {
                            mainHandler.postDelayed(readyDismiss, READY_SETTLE_MS);
                        } else {
                            mainHandler.postDelayed(drawGraceDismiss, DRAW_GRACE_MS);
                        }
                    });
                }
            });
        }
        mainHandler.postDelayed(bootTimeout, BOOT_SCREEN_TIMEOUT_MS);
        installCpuIsolationProbe();
    }

    /**
     * Serves the bundled app with COOP/COEP response headers so the loaded
     * page becomes cross-origin isolated. Only then does the browser expose
     * SharedArrayBuffer, which wllama needs before it may start WASM worker
     * threads; without it llama.cpp silently runs single-threaded, which is
     * the dominant reason CPU inference felt slow. Only responses the
     * Capacitor bridge answers locally (https://localhost) are decorated, and
     * every other WebViewClient callback is delegated, so links, error pages
     * and plugin behaviour stay exactly as they were.
     */
    private void installIsolationHeaders(WebView webView) {
        // WebViewClient#getWebViewClient exists only on API 26+; older devices
        // keep the previous single-thread behaviour rather than crash.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        final WebViewClient original;
        try {
            original = webView.getWebViewClient();
        } catch (RuntimeException e) {
            Log.i("HermesPerf", "isolation headers skipped: " + e.getMessage());
            return;
        }
        if (original == null || original instanceof IsolationWebViewClient) return;
        // Allowlist first: the start page request can arrive while onCreate is
        // still running, so the origin must be allowlisted before the first
        // response is decorated or that document only gets "logical" isolation.
        allowCrossOriginIsolation(webView);
        webView.setWebViewClient(new IsolationWebViewClient(original));
        Log.i("HermesPerf", "COOP/COEP isolation headers installed");
    }

    /**
     * WebView grants only "logical" cross-origin isolation from COOP/COEP
     * headers, which leaves SharedArrayBuffer undefined. androidx.webkit 1.18
     * (WebView 153+) can grant concrete isolation to an allowlisted origin
     * when the page also sends Document-Isolation-Policy, which is what
     * actually unlocks wllama's WASM worker threads. Older devices or WebView
     * versions report the feature as unsupported and keep today's
     * single-threaded behaviour. The androidx.webkit library itself declares
     * minSdk 24, so the manifest overrides it for API 22-23 and this method
     * returns before touching any of those classes.
     */
    private void allowCrossOriginIsolation(WebView webView) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.CROSS_ORIGIN_ISOLATED_ALLOWLIST)) {
                WebViewCompat.getProfile(webView).setCrossOriginIsolatedAllowlist(
                        new HashSet<>(Collections.singletonList("https://localhost")));
                Log.i("HermesPerf", "cross-origin isolation allowlisted for https://localhost");
            } else {
                Log.i("HermesPerf", "cross-origin isolation allowlist unsupported by this WebView");
            }
        } catch (Throwable t) {
            Log.i("HermesPerf", "cross-origin isolation allowlist skipped: " + t);
        }
    }

    /**
     * Wraps Capacitor's own client: adds the isolation headers to locally
     * served responses and forwards everything else unchanged.
     */
    private class IsolationWebViewClient extends WebViewClient {
        private final WebViewClient original;
        /** Only ever consider one isolation reload, so a device whose WebView
         *  ignores the allowlist API cannot reload-loop. */
        private boolean isolationRecheckDone;

        IsolationWebViewClient(WebViewClient original) {
            this.original = original;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            WebResourceResponse response;
            try {
                response = original.shouldInterceptRequest(view, request);
            } catch (RuntimeException e) {
                return null;
            }
            if (response == null || response.getMimeType() == null) return response;
            Map<String, String> headers = response.getResponseHeaders();
            Map<String, String> merged = headers != null ? new HashMap<>(headers) : new HashMap<>();
            // "credentialless" still qualifies for cross-origin isolation but
            // keeps no-cors third-party assets (the Vision studio's Unsplash
            // sample photos) loading instead of blocking them.
            merged.put("Cross-Origin-Opener-Policy", "same-origin");
            merged.put("Cross-Origin-Embedder-Policy", "credentialless");
            // Per-document isolation: this is the header WebView 153+ honours
            // together with the allowlist call above; COOP/COEP alone only ever
            // yields "logical" isolation here (crossOriginIsolated stays false).
            merged.put("Document-Isolation-Policy", "isolate-and-credentialless");
            try {
                response.setResponseHeaders(merged);
            } catch (RuntimeException e) {
                // Never trade a working response for a decorated one.
                return response;
            }
            if (response.getMimeType().startsWith("text/html")) {
                Log.i("HermesPerf", "document headers: " + merged);
            }
            return response;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return original.shouldOverrideUrlLoading(view, request);
        }

        @Deprecated
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return original.shouldOverrideUrlLoading(view, url);
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            original.onPageStarted(view, url, favicon);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            original.onPageFinished(view, url);
            recheckIsolation(view);
        }

        /**
         * Capacitor starts the first document load while the activity is still
         * inside super.onCreate, so that response slips past this wrapper and
         * arrives without the isolation headers. Once the first load settles,
         * ask the page whether it actually got isolated and reload exactly
         * once if it did not - the reload is served through this wrapper, so
         * the document finally carries Document-Isolation-Policy and the page
         * gains SharedArrayBuffer. The flag makes this one-shot: a WebView
         * that ignores the allowlist API simply keeps today's behaviour.
         *
         * evaluateJavascript hands the callback the JSON encoding of the
         * script's result, so the script must yield the boolean itself. The
         * old String(window.crossOriginIsolated) evaluated to the JS string
         * "true", which arrives as the 7-character Java "\"true\"" and never
         * equals "true": the guard read "not isolated" on every launch and
         * each cold start paid a full extra document load even when the page
         * was already isolated.
         */
        private void recheckIsolation(WebView view) {
            if (isolationRecheckDone) return;
            isolationRecheckDone = true;
            try {
                view.evaluateJavascript("window.crossOriginIsolated", value -> {
                    if (!"true".equals(value)) {
                        Log.i("HermesPerf", "first load not isolated, reloading with headers");
                        view.post(view::reload);
                    }
                });
            } catch (RuntimeException e) {
                Log.i("HermesPerf", "isolation recheck skipped: " + e.getMessage());
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            original.onReceivedError(view, request, error);
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
            original.onReceivedHttpError(view, request, errorResponse);
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            return original.onRenderProcessGone(view, detail);
        }
    }

    /**
     * One-shot capability probe logged ~4s after boot: whether the loaded page
     * is cross-origin isolated decides if wllama may spawn WASM worker threads.
     * Without SharedArrayBuffer the CPU inference engine silently runs on a
     * single thread (several times slower), so this line tells a gate which
     * mode the device actually got.
     */
    private void installCpuIsolationProbe() {
        mainHandler.postDelayed(() -> {
            if (isFinishing() || isDestroyed()) return;
            WebView webView = getBridge() == null ? null : getBridge().getWebView();
            if (webView == null) return;
            webView.evaluateJavascript(
                    "JSON.stringify({iso:crossOriginIsolated,"
                            + "sab:typeof SharedArrayBuffer,"
                            + "hc:navigator.hardwareConcurrency})",
                    value -> Log.i("HermesPerf", "cpu isolation probe: " + value));
        }, 4000L);
    }

    private void installBootScreen() {
        ViewGroup root = findViewById(android.R.id.content);
        if (root == null) return;

        FrameLayout screen = new FrameLayout(this);
        screen.setBackgroundColor(Color.parseColor("#09090B"));
        screen.setClickable(true);
        screen.setFocusable(true);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_HORIZONTAL);
        // A wrap_content column is narrower than the letter-spaced title, which
        // clipped the last letter ("HERME"). Full width, with side padding so
        // the title never touches the screen edge.
        int columnPad = (int) (24 * getResources().getDisplayMetrics().density);
        column.setPadding(columnPad, 0, columnPad, 0);

        TextView title = new TextView(this);
        title.setText("HERMES");
        title.setTextColor(Color.parseColor("#FAFAFA"));
        title.setTextSize(26);
        title.setGravity(Gravity.CENTER);
        column.addView(title, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView subtitle = new TextView(this);
        subtitle.setText("Starting on-device AI");
        subtitle.setTextColor(Color.parseColor("#A1A1AA"));
        subtitle.setTextSize(12);
        subtitle.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subtitleParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subtitleParams.topMargin = (int) (10 * getResources().getDisplayMetrics().density);
        column.addView(subtitle, subtitleParams);

        FrameLayout.LayoutParams columnParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        columnParams.gravity = Gravity.CENTER;
        screen.addView(column, columnParams);

        root.addView(screen, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        bootScreen = screen;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        // BridgeActivity.load() calls this with getIntent() itself, so the
        // launch intent is its own replay; a genuine warm share is a different
        // object. That distinction lets the plugin drop a retained SEND intent
        // after process death without dropping a real second share.
        boolean launchReplay = intent == getIntent();
        super.onNewIntent(intent);
        // A share that arrives while the app is already open (launchMode
        // singleTask): keep it as the current intent and hand the text over
        // without a restart.
        setIntent(intent);
        HermesShare.handleIntent(intent, launchReplay);
        String action = intent == null ? null : intent.getAction();
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_PROCESS_TEXT.equals(action)) {
            Log.i("HermesShare", launchReplay
                    ? "share intent path: launch replay"
                    : "share intent path: warm share");
        }
        normaliseShareIntent();
    }

    /**
     * Replaces a SEND/PROCESS_TEXT activity intent with a plain MAIN intent so
     * a later read of getIntent() in this activity carries no share payload.
     * The task's retained base intent is fixed only by the fingerprint; this is
     * the in-process half of the same guarantee.
     */
    private void normaliseShareIntent() {
        Intent current = getIntent();
        if (current == null) return;
        String action = current.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_PROCESS_TEXT.equals(action)) {
            return;
        }
        Intent clean = new Intent(Intent.ACTION_MAIN);
        clean.addCategory(Intent.CATEGORY_LAUNCHER);
        clean.setClass(this, MainActivity.class);
        setIntent(clean);
        Log.i("HermesShare", "activity intent normalised after share (SEND payload cleared)");
    }

    /** Called from HermesBoot.ready() on the Capacitor plugin thread. */
    static void onWebViewReady() {
        MainActivity activity = liveActivity.get();
        if (activity == null) return;
        activity.mainHandler.post(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            activity.contentReady = true;
            // A ready signal before the first draw waits for that draw; the
            // overlay may only go once the WebView surface is actually there.
            if (activity.webViewDrawn) {
                activity.mainHandler.postDelayed(activity.readyDismiss, READY_SETTLE_MS);
            }
            // Hydration can change layout after the first draw. One more
            // invalidate makes sure the presented frame follows it.
            activity.nudgeWebView();
        });
    }

    private void nudgeWebView() {
        if (isFinishing() || isDestroyed()) return;
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        webView.requestLayout();
        webView.invalidate();
        // A second pass after layout: Android WebView sometimes only submits
        // its next frame on the vsync after invalidation.
        webView.postDelayed(webView::invalidate, 300);
    }

    /**
     * Removes the native boot screen. The first WebView draw can be a blank
     * surface, so the overlay never goes before the WebView has drawn: either
     * on the web ready() signal (early), 800ms after that draw (fallback), or
     * the hard timeout if the WebView never draws at all.
     *
     * @param reason "ready", "draw+grace" or "timeout"; logged so a gate can
     *     tell which path actually revealed the app.
     */
    private void dismissBootScreen(String reason) {
        mainHandler.removeCallbacks(bootTimeout);
        mainHandler.removeCallbacks(drawGraceDismiss);
        mainHandler.removeCallbacks(readyDismiss);
        View screen = bootScreen;
        if (screen == null) return;
        bootScreen = null;

        ViewGroup parent = screen.getParent() instanceof ViewGroup ? (ViewGroup) screen.getParent() : null;
        if (parent != null) parent.removeView(screen);

        // A committed DOM is not always a presented frame on Android WebView.
        // Force one layout/paint pass at handover; this is the same class of
        // invalidation a rotation was performing manually.
        nudgeWebView();
        android.util.Log.i("HermesBoot", "boot screen removed (" + reason + ") and WebView invalidated");
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacks(bootTimeout);
        mainHandler.removeCallbacks(drawGraceDismiss);
        mainHandler.removeCallbacks(readyDismiss);
        if (liveActivity.get() == this) liveActivity = new WeakReference<>(null);
        super.onDestroy();
    }
}

