import type { Metadata } from "next";
import { InformationNodes } from "@local/components/information-nodes";

export const metadata: Metadata = { title: "信息节点" };

export default function InformationNodesPage() {
  return <InformationNodes />;
}
