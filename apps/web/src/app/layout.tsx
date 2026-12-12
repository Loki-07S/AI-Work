import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import { NavHeader } from "@/components/NavHeader";
import { getServerNavMe } from "@/lib/server-auth";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "AIWork — Your AI coding agents, remembered",
  description:
    "Capture every prompt, decision, file edit, and checkpoint across Claude Code, Codex, and Cursor.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const initialMe = await getServerNavMe();
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`}>
      <body>
        <NavHeader initialMe={initialMe}>{children}</NavHeader>
      </body>
    </html>
  );
}
