"use client";

import { useSearchParams } from "next/navigation";

const MESSAGES: Record<string, string> = {
  access_restricted: "Acesso restrito. Só a conta autorizada pode entrar no Doozy.",
};

export function LoginError() {
  const error = useSearchParams().get("error");
  if (!error) return null;
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
    >
      {MESSAGES[error] ?? "Não foi possível entrar. Tente de novo."}
    </p>
  );
}
