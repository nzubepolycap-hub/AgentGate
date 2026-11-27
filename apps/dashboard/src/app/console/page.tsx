import type { Metadata } from "next";
import { Console } from "@/components/console/Console";

export const metadata: Metadata = { title: "Provider console" };

export default function ConsolePage() {
  return <Console />;
}
