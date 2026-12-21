import type { Metadata } from "next";

export const metadata: Metadata = { title: "Inbox" };

// The list is the layout, so opening a card (inbox/[n]) keeps it mounted underneath.
export default function InboxPage() {
  return null;
}
