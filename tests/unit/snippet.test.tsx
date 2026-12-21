// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Snippet } from "@/components/search/snippet";

describe("Snippet", () => {
  it("marks the matches and keeps everything else as text", () => {
    const { container } = render(<Snippet text="antes da ⟦migração⟧ e <b>da</b> ⟦base⟧" />);
    expect([...container.querySelectorAll("mark")].map((m) => m.textContent)).toEqual([
      "migração",
      "base",
    ]);
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toBe("antes da migração e <b>da</b> base");
  });
});
