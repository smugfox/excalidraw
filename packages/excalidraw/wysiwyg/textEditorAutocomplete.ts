import { KEYS, isTestEnv } from "@excalidraw/common";

import { isTextElement } from "@excalidraw/element";

import type App from "../components/App";

/**
 * Word-autocomplete for the text editor (`textWysiwyg`).
 *
 * As the user types, we suggest words that already appear in other text
 * elements on the canvas (a "scene dictionary"). This nudges users towards
 * consistent labelling without any network calls or external dependencies.
 *
 * The suggestion list is a caret-anchored dropdown rendered as plain DOM
 * (matching the imperative nature of `textWysiwyg`) and styled to match
 * Excalidraw's existing popups (see `textEditorAutocomplete.scss`).
 */

const MIN_PREFIX_LENGTH = 2;
const MAX_SUGGESTIONS = 6;

// a "word" is a run of letters/numbers, optionally joined by - or _
const WORD_AT_CARET = /[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;
const TOKENIZE = /[\p{L}\p{N}][\p{L}\p{N}_-]*/gu;

type Suggestion = { word: string; count: number };

export class TextEditorAutocomplete {
  private container: HTMLDivElement | null = null;
  private list: HTMLUListElement | null = null;
  private itemEls: HTMLLIElement[] = [];

  private suggestions: Suggestion[] = [];
  private activeIndex = 0;
  /** the prefix currently being completed (the word ending at the caret) */
  private prefix = "";
  /** caret index at which the current prefix ends */
  private prefixEnd = 0;
  private visible = false;
  /** suppress reopening immediately after an explicit accept */
  private suppressNextInput = false;

  /** words from the scene (excluding the edited element), built once */
  private readonly sceneWords: Map<string, Suggestion>;

  constructor(
    private readonly editable: HTMLTextAreaElement,
    private readonly app: App,
    private readonly editingElementId: string,
  ) {
    this.sceneWords = this.collectSceneWords();
  }

  /** Gather a frequency-ranked dictionary from other text elements. */
  private collectSceneWords(): Map<string, Suggestion> {
    const words = new Map<string, Suggestion>();
    const elements = this.app.scene.getNonDeletedElements();

    for (const element of elements) {
      if (!isTextElement(element) || element.id === this.editingElementId) {
        continue;
      }
      this.tokenizeInto(element.originalText, words);
    }

    return words;
  }

  private tokenizeInto(text: string, words: Map<string, Suggestion>) {
    const matches = text.match(TOKENIZE);
    if (!matches) {
      return;
    }
    for (const word of matches) {
      // skip pure numbers — they're rarely useful completions
      if (!/[\p{L}]/u.test(word)) {
        continue;
      }
      const key = word.toLowerCase();
      const existing = words.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        // store with the word's first-seen casing
        words.set(key, { word, count: 1 });
      }
    }
  }

  /** Compute the suggestions for the word currently ending at the caret. */
  private computeSuggestions(): Suggestion[] {
    const { selectionStart, selectionEnd, value } = this.editable;

    // only complete a collapsed caret sitting at the *end* of a word
    if (selectionStart !== selectionEnd) {
      return [];
    }
    const nextChar = value[selectionStart];
    if (nextChar && /[\p{L}\p{N}_-]/u.test(nextChar)) {
      return [];
    }

    const match = value.slice(0, selectionStart).match(WORD_AT_CARET);
    if (!match || match[0].length < MIN_PREFIX_LENGTH) {
      return [];
    }

    this.prefix = match[0];
    this.prefixEnd = selectionStart;
    const prefixLower = this.prefix.toLowerCase();

    // merge scene words with words typed live in the current element so the
    // user's own in-progress text contributes too
    const merged = new Map(this.sceneWords);
    this.tokenizeInto(value, merged);

    const results: Suggestion[] = [];
    for (const entry of merged.values()) {
      const lower = entry.word.toLowerCase();
      if (lower === prefixLower || !lower.startsWith(prefixLower)) {
        continue;
      }
      results.push(entry);
    }

    results.sort(
      (a, b) =>
        b.count - a.count ||
        a.word.length - b.word.length ||
        a.word.localeCompare(b.word),
    );

    return results.slice(0, MAX_SUGGESTIONS);
  }

  /** Recompute + (re)render the dropdown. Call on input / caret change. */
  onInput() {
    if (this.suppressNextInput) {
      this.suppressNextInput = false;
      this.hide();
      return;
    }

    const suggestions = this.computeSuggestions();
    if (suggestions.length === 0) {
      this.hide();
      return;
    }

    this.suggestions = suggestions;
    this.activeIndex = 0;
    this.render();
    this.reposition();
  }

  /**
   * Handle a keydown while editing. Returns `true` if the key was consumed by
   * the autocomplete (caller should stop further handling).
   */
  onKeyDown(event: KeyboardEvent): boolean {
    if (!this.visible) {
      return false;
    }

    switch (event.key) {
      case KEYS.ARROW_DOWN:
        event.preventDefault();
        this.move(1);
        return true;
      case KEYS.ARROW_UP:
        event.preventDefault();
        this.move(-1);
        return true;
      case KEYS.ENTER:
      case KEYS.TAB:
        event.preventDefault();
        this.accept(this.activeIndex);
        return true;
      case KEYS.ESCAPE:
        event.preventDefault();
        this.hide();
        return true;
      default:
        return false;
    }
  }

  private move(delta: number) {
    const len = this.suggestions.length;
    this.activeIndex = (this.activeIndex + delta + len) % len;
    this.updateActive();
  }

  private accept(index: number) {
    const suggestion = this.suggestions[index];
    if (!suggestion) {
      return;
    }
    const { value } = this.editable;
    const before = value.slice(0, this.prefixEnd - this.prefix.length);
    const after = value.slice(this.prefixEnd);
    const nextValue = `${before}${suggestion.word}${after}`;
    const caret = before.length + suggestion.word.length;

    this.editable.value = nextValue;
    this.editable.setSelectionRange(caret, caret);
    this.hide();

    // don't immediately reopen suggestions for the just-completed word
    this.suppressNextInput = true;
    // notify the editor so it resizes the element + persists originalText
    this.editable.dispatchEvent(new Event("input"));
    this.editable.focus();
  }

  // --- rendering -----------------------------------------------------------

  private ensureContainer() {
    if (this.container) {
      return;
    }
    const container = document.createElement("div");
    container.className = "excalidraw-autocomplete";
    container.setAttribute("role", "listbox");
    container.setAttribute("aria-label", "Text suggestions");

    const list = document.createElement("ul");
    list.className = "excalidraw-autocomplete__list";
    container.appendChild(list);

    // keep textarea focus when interacting with the dropdown
    container.addEventListener("pointerdown", (event) => {
      event.preventDefault();
    });

    this.editable.parentElement?.appendChild(container);
    this.container = container;
    this.list = list;
  }

  private render() {
    this.ensureContainer();
    const list = this.list!;
    list.innerHTML = "";
    this.itemEls = [];

    this.suggestions.forEach((suggestion, index) => {
      const item = document.createElement("li");
      item.className = "excalidraw-autocomplete__item";
      item.setAttribute("role", "option");

      // matched prefix rendered subtly, completion emphasised
      const matched = document.createElement("span");
      matched.className = "excalidraw-autocomplete__matched";
      matched.textContent = suggestion.word.slice(0, this.prefix.length);
      const rest = document.createElement("span");
      rest.className = "excalidraw-autocomplete__rest";
      rest.textContent = suggestion.word.slice(this.prefix.length);
      item.appendChild(matched);
      item.appendChild(rest);

      item.addEventListener("pointerup", (event) => {
        event.preventDefault();
        this.accept(index);
      });
      item.addEventListener("pointermove", () => {
        if (this.activeIndex !== index) {
          this.activeIndex = index;
          this.updateActive();
        }
      });

      list.appendChild(item);
      this.itemEls.push(item);
    });

    this.visible = true;
    this.updateActive();
  }

  private updateActive() {
    this.itemEls.forEach((el, index) => {
      const isActive = index === this.activeIndex;
      el.classList.toggle("excalidraw-autocomplete__item--active", isActive);
      el.setAttribute("aria-selected", String(isActive));
      if (isActive) {
        el.scrollIntoView?.({ block: "nearest" });
      }
    });
  }

  /** Anchor the dropdown just below the text editor box. */
  reposition() {
    if (!this.visible || !this.container) {
      return;
    }
    if (isTestEnv()) {
      return;
    }
    const rect = this.editable.getBoundingClientRect();
    const container = this.container;

    // make it measurable before clamping
    container.style.visibility = "hidden";
    container.style.left = "0px";
    container.style.top = "0px";

    const gap = 4;
    const margin = 8;
    const ownWidth = container.offsetWidth;
    const ownHeight = container.offsetHeight;

    let left = rect.left;
    let top = rect.bottom + gap;

    // clamp horizontally to the viewport
    left = Math.min(left, window.innerWidth - ownWidth - margin);
    left = Math.max(margin, left);

    // flip above the box if there's no room below
    if (top + ownHeight > window.innerHeight - margin && rect.top > ownHeight) {
      top = rect.top - gap - ownHeight;
    }

    container.style.left = `${left}px`;
    container.style.top = `${top}px`;
    container.style.visibility = "visible";
  }

  hide() {
    if (!this.visible) {
      return;
    }
    this.visible = false;
    if (this.container) {
      this.container.style.visibility = "hidden";
    }
  }

  isOpen() {
    return this.visible;
  }

  destroy() {
    this.container?.remove();
    this.container = null;
    this.list = null;
    this.itemEls = [];
    this.visible = false;
  }
}
