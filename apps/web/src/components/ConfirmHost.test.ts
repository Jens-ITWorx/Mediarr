import { describe, expect, it, vi } from "vitest";

vi.mock("../i18n/messages.js", () => ({
  t: (key: string) =>
    ({
      "ux.confirm.title": "Weet je het zeker?",
      "ux.confirm.delete": "Verwijderen",
      "ux.confirm.ok": "Bevestigen",
    })[key] ?? key,
}));

const { confirmParts } = await import("./ConfirmHost.js");

describe("confirmParts", () => {
  it("turns the question into the title and its verb into the button", () => {
    expect(
      confirmParts("“Qbit” verwijderen? Bestaande downloads en bestanden blijven ongemoeid.", true)
    ).toEqual({
      title: "“Qbit” verwijderen?",
      body: "Bestaande downloads en bestanden blijven ongemoeid.",
      confirm: "Verwijderen",
    });
    expect(confirmParts("Deze configuratie-import toepassen? Eerst wordt een back-up gemaakt.", false)).toMatchObject({
      title: "Deze configuratie-import toepassen?",
      confirm: "Toepassen",
    });
    expect(confirmParts("“Dune” downloaden?", false)).toEqual({
      title: "“Dune” downloaden?",
      body: null,
      confirm: "Downloaden",
    });
  });

  it("keeps a caller's label and falls back when there is no question", () => {
    expect(confirmParts("Je hebt niet-opgeslagen wijzigingen.", true, "Wijzigingen weggooien")).toEqual({
      title: "Weet je het zeker?",
      body: "Je hebt niet-opgeslagen wijzigingen.",
      confirm: "Wijzigingen weggooien",
    });
    expect(confirmParts("Is dit goed?", false).confirm).toBe("Bevestigen");
    expect(confirmParts("Is dit goed?", true).confirm).toBe("Verwijderen");
  });
});
