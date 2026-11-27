import type { Metadata, Viewport } from "next";
import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "AgentGate", template: "%s · AgentGate" },
  description: "Know-Your-Agent for the agent economy: Agent ID verification, reputation tiers and x402 pricing.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="border-b border-line">
          <nav className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3" aria-label="Main">
            <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
              <Image src="/logo.png" alt="" width={28} height={28} priority className="rounded-md" />
              AgentGate
            </Link>
            <div className="flex items-center gap-5 text-sm">
              <Link href="/#lookup" className="text-muted hover:text-ink">
                Passport
              </Link>
              <Link href="/console" className="rounded-lg bg-brand px-3 py-1.5 font-medium text-brand-ink hover:opacity-90">
                Provider console
              </Link>
            </div>
          </nav>
        </header>
        <main className="mx-auto max-w-5xl px-4 py-8">{children}</main>
        <footer className="mx-auto max-w-5xl px-4 py-10 text-sm text-muted">
          Identity via Agent ID · reputation via ERC-8004 · payments via x402. Open source (MIT).
        </footer>
      </body>
    </html>
  );
}
