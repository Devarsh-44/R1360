import type { CapacitorConfig } from "@capacitor/cli";

// Capacitor turns the built website (dist/) into the iOS and Android apps.
// appId is the app's permanent store identity: it can't change after the first upload.
const config: CapacitorConfig = {
  appId: "io.github.devarsh44.ri360",
  appName: "RI360",
  webDir: "dist",
  // The app needs Chrome 111 or newer inside Android's WebView. Phones with an older one get a page
  // that says how to update it, instead of a blank screen.
  server: { errorPath: "update-webview.html" },
  android: { minWebViewVersion: 111 },
  plugins: {
    SystemBars: {
      // Android: draw edge to edge and expose --safe-area-inset-* to CSS.
      insetsHandling: "css",
      initialViewportFitValueHint: "cover",
    },
  },
};

export default config;
