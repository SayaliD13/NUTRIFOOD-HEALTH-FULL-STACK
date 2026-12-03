document.addEventListener("DOMContentLoaded", () => {
  const btn = document.getElementById("lang-toggle");
  if (!btn) return;

  const label = document.getElementById("lang-label");
  let language = document.body.dataset.language || "English";
  let version = 0;
  let processing = false;

  const originals = new Map();
  const originalPlaceholders = new Map();
  const queuedNodes = new Set();
  const queuedPlaceholders = new Set();
  const retryCounts = new WeakMap();

  let translatedNodes = new WeakSet();
  let translatedPlaceholders = new WeakSet();

  const BATCH_SIZE = 30;
  const MAX_RETRIES = 1;

  function shouldTranslate(node) {
    const parent = node.parentElement;
    if (!parent) return false;

    if ([
      "SCRIPT", "STYLE", "NOSCRIPT", "INPUT",
      "TEXTAREA", "SELECT", "OPTION", "CODE", "PRE"
    ].includes(parent.tagName)) return false;

    if (parent.closest(
      ".brand, .user-pill, [data-no-translate], .chat-fab"
    )) return false;

    const text = (node.nodeValue || "").trim();

    if (text.length < 2) return false;
    if (/^[\d\W]+$/.test(text)) return false;
    if (/[\u0900-\u097F]/.test(text)) return false;

    return true;
  }

  function shouldTranslatePlaceholder(element) {
    if (!element || !element.isConnected) return false;
    if (!element.hasAttribute("placeholder")) return false;

    if (element.closest("[data-no-translate], .brand, .user-pill")) {
      return false;
    }

    const value = element.getAttribute("placeholder") || "";

    return value.trim().length >= 2 &&
      !/[\u0900-\u097F]/.test(value);
  }

  function collectTextNodes(root) {
    if (!root) return;

    if (root.nodeType === Node.TEXT_NODE) {
      if (shouldTranslate(root) && !translatedNodes.has(root)) {
        queuedNodes.add(root);
      }
      return;
    }

    if (
      root.nodeType !== Node.ELEMENT_NODE &&
      root.nodeType !== Node.DOCUMENT_NODE
    ) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;

    while ((node = walker.nextNode())) {
      if (shouldTranslate(node) && !translatedNodes.has(node)) {
        queuedNodes.add(node);
      }
    }
  }

  function collectPlaceholders(root) {
    if (!root) return;

    if (
      root.nodeType === Node.ELEMENT_NODE &&
      shouldTranslatePlaceholder(root) &&
      !translatedPlaceholders.has(root)
    ) {
      queuedPlaceholders.add(root);
    }

    if (
      root.nodeType !== Node.ELEMENT_NODE &&
      root.nodeType !== Node.DOCUMENT_NODE
    ) return;

    root.querySelectorAll?.("[placeholder]").forEach(element => {
      if (
        shouldTranslatePlaceholder(element) &&
        !translatedPlaceholders.has(element)
      ) {
        queuedPlaceholders.add(element);
      }
    });
  }

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function requestTranslations(texts) {
    const response = await fetch("/api/translate-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts })
    });

    if (!response.ok) {
      throw new Error("Translation API HTTP " + response.status);
    }

    const data = await response.json();

    if (
      !data.ok ||
      data.offline ||
      !Array.isArray(data.translations) ||
      data.translations.length !== texts.length
    ) {
      throw new Error("Invalid translation API response.");
    }

    return data.translations;
  }

  async function processQueue() {
    if (processing || language !== "Hindi") return;

    processing = true;
    const currentVersion = version;

    try {
      while (
        (queuedNodes.size || queuedPlaceholders.size) &&
        language === "Hindi"
      ) {
        if (currentVersion !== version) break;

        const batch = [];

        while (batch.length < BATCH_SIZE && queuedNodes.size) {
          const node = queuedNodes.values().next().value;
          queuedNodes.delete(node);

          if (node.isConnected && shouldTranslate(node)) {
            batch.push({
              type: "text",
              element: node,
              original: node.nodeValue
            });
          }
        }

        while (batch.length < BATCH_SIZE && queuedPlaceholders.size) {
          const element = queuedPlaceholders.values().next().value;
          queuedPlaceholders.delete(element);

          if (
            shouldTranslatePlaceholder(element) &&
            !translatedPlaceholders.has(element)
          ) {
            batch.push({
              type: "placeholder",
              element,
              original: element.getAttribute("placeholder")
            });
          }
        }

        if (!batch.length) continue;

        try {
          const translations = await requestTranslations(
            batch.map(item => item.original.trim())
          );

          if (currentVersion !== version || language !== "Hindi") break;

          for (let i = 0; i < batch.length; i++) {
            const item = batch[i];
            const element = item.element;
            const translated = translations[i];

            if (
              !element.isConnected ||
              typeof translated !== "string" ||
              !translated.trim()
            ) continue;

            if (item.type === "text") {
              if (!originals.has(element)) {
                originals.set(element, item.original);
              }

              const leading = item.original.match(/^\s*/)[0];
              const trailing = item.original.match(/\s*$/)[0];

              element.nodeValue =
                leading + translated.trim() + trailing;

              translatedNodes.add(element);
            } else {
              if (!originalPlaceholders.has(element)) {
                originalPlaceholders.set(element, item.original);
              }

              element.setAttribute("placeholder", translated.trim());
              translatedPlaceholders.add(element);
            }

            retryCounts.delete(element);
          }
        } catch (error) {
          console.warn("Translation batch failed:", error);

          const retryItems = [];

          for (const item of batch) {
            const count = retryCounts.get(item.element) || 0;

            if (item.element.isConnected && count < MAX_RETRIES) {
              retryCounts.set(item.element, count + 1);
              retryItems.push(item);
            }
          }

          if (retryItems.length) {
            await wait(1000);

            if (currentVersion !== version || language !== "Hindi") break;

            for (const item of retryItems) {
              if (item.type === "text") {
                queuedNodes.add(item.element);
              } else {
                queuedPlaceholders.add(item.element);
              }
            }
          } else {
            console.warn("Some text remains untranslated after retry.");
          }
        }
      }
    } finally {
      processing = false;

      if (
        language === "Hindi" &&
        currentVersion === version &&
        (queuedNodes.size || queuedPlaceholders.size)
      ) {
        processQueue();
      }
    }
  }

  function restoreOriginalText() {
    version++;
    queuedNodes.clear();
    queuedPlaceholders.clear();

    originals.forEach((original, node) => {
      if (node.isConnected) node.nodeValue = original;
    });

    originalPlaceholders.forEach((original, element) => {
      if (element.isConnected) {
        element.setAttribute("placeholder", original);
      }
    });

    translatedNodes = new WeakSet();
    translatedPlaceholders = new WeakSet();
  }

  async function applyLanguage() {
    version++;

    document.documentElement.lang =
      language === "Hindi" ? "hi" : "en";

    document.body.dataset.language = language;

    if (language === "English") {
      restoreOriginalText();
    } else {
      collectTextNodes(document.body);
      collectPlaceholders(document.body);
      await processQueue();
    }

    if (label) {
      label.textContent = language === "English" ? "Hindi" : "English";
    }
  }

  const observer = new MutationObserver(records => {
    if (language !== "Hindi") return;

    for (const record of records) {
      if (record.type === "characterData") {
        collectTextNodes(record.target);
      }

      if (record.type === "attributes") {
        collectPlaceholders(record.target);
      }

      record.addedNodes?.forEach(node => {
        collectTextNodes(node);
        collectPlaceholders(node);
      });
    }

    processQueue();
  });

  observer.observe(document.body, {
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["placeholder"],
    subtree: true
  });

  btn.addEventListener("click", async () => {
    if (btn.disabled) return;

    btn.disabled = true;

    const nextLanguage =
      language === "English" ? "Hindi" : "English";

    try {
      const response = await fetch("/api/language", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: nextLanguage })
      });

      if (!response.ok) {
        throw new Error("Could not save language preference.");
      }

      language = nextLanguage;
      await applyLanguage();
    } catch (error) {
      console.error("Language switch failed:", error);
    } finally {
      btn.disabled = false;
    }
  });

  applyLanguage();
});
