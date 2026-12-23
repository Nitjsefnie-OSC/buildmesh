const BUTTON_OR_LINK = 'button, a[href], [role="button"]';
const INTERACTIVE = `${BUTTON_OR_LINK}, input, select, textarea, [tabindex]`;

export function nestedInteractive(card: HTMLElement): string[] {
  return [...card.querySelectorAll(INTERACTIVE)]
    .filter((element) => {
      const outer = element.parentElement?.closest(BUTTON_OR_LINK);
      return outer !== null && outer !== undefined && card.contains(outer);
    })
    .map((element) => element.outerHTML);
}
