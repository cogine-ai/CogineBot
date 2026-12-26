import type { File } from "expo-file-system";
import { FileMode } from "expo-file-system";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";

// A declared MIME type alone is not enough to send arbitrary attachments to a WebView.
// Read only the envelope, leaving decoding and paging to the system PDF viewer.
function hasPdfEnvelope(file: File): boolean {
  if (!file.uri.startsWith("file:///") || !file.uri.endsWith(".pdf")) return false;
  const handle = file.open(FileMode.ReadOnly);
  try {
    const size = handle.size;
    if (!size || size < 13) return false;
    if (!/^%PDF-\d\.\d$/.test(String.fromCharCode(...handle.readBytes(8)))) return false;
    const tailSize = Math.min(1024, size);
    handle.offset = size - tailSize;
    return String.fromCharCode(...handle.readBytes(tailSize)).includes("%%EOF");
  } finally {
    handle.close();
  }
}

export function PdfArtifactPreview({ file, label }: { file: File; label: string }) {
  const { t } = useI18n();
  const [verified, setVerified] = useState<File | null | undefined>(undefined);
  useEffect(() => {
    try {
      setVerified(hasPdfEnvelope(file) ? file : null);
    } catch {
      setVerified(null);
    }
  }, [file]);

  if (verified === null) {
    return (
      <View style={styles.centered}>
        <Text accessibilityRole="alert" style={{ color: native.secondaryLabel }}>
          {t("Could not load this file.")}
        </Text>
      </View>
    );
  }
  if (verified !== file) return null;

  const uri = file.uri;
  return (
    <WebView
      key={uri}
      accessibilityLabel={label}
      source={{ uri }}
      allowingReadAccessToURL={uri}
      incognito
      cacheEnabled={false}
      javaScriptEnabled={false}
      domStorageEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      sharedCookiesEnabled={false}
      dataDetectorTypes="none"
      allowsLinkPreview={false}
      // Handle every navigation here so the WebView never hands links to external apps.
      originWhitelist={["*"]}
      onShouldStartLoadWithRequest={(request) => request.url === uri}
      onOpenWindow={() => undefined}
      onError={() => setVerified(null)}
      onContentProcessDidTerminate={() => setVerified(null)}
    />
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: "center", justifyContent: "center", padding: 20 },
});
