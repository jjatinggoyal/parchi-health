import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://parchi-health.vercel.app"),
  title: "Parchi — understand what your doctor told you",
  description:
    "A prescription is lossy compression of a consultation. Parchi reads the handwriting, listens to the visit, and gives you back the full picture — spoken in your own language.",
  applicationName: "Parchi",
  openGraph: {
    title: "Parchi — understand what your doctor told you",
    description:
      "Reads your handwritten prescription, listens to the consultation, and reconciles both — spoken in 8 Indian languages.",
    url: "https://parchi-health.vercel.app",
    siteName: "Parchi",
    locale: "en_IN",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Parchi — understand what your doctor told you",
    description: "Your prescription and your consultation, reconciled and read aloud in your language.",
  },
};

export const viewport: Viewport = {
  themeColor: "#0ea5e9",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
