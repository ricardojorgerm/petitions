// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/*
 * The one script every page loads: the theme (light, dark or automatic, chosen in the footer and remembered in this
 * browser only, with no cookie, and applied before the stylesheet so the page never flashes) and the account link.
 */
(function () {
  var root = document.documentElement;
  var stored = null;
  try {
    stored = localStorage.getItem("theme");
  } catch (error) {
    stored = null;
  }
  if (stored === "light" || stored === "dark") root.setAttribute("data-theme", stored);

  function current() {
    return root.getAttribute("data-theme") || "auto";
  }
  function paint() {
    var dark =
      current() === "dark" ||
      (current() === "auto" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    var meta = document.querySelector('meta[name="theme-color"]:not([media])');
    // The two colours come from the page (data-light, data-dark), so none is written here.
    if (meta)
      meta.setAttribute(
        "content",
        meta.getAttribute(dark ? "data-dark" : "data-light") || meta.getAttribute("content") || "",
      );
    var buttons = document.querySelectorAll("[data-theme-choice]");
    for (var i = 0; i < buttons.length; i++)
      buttons[i].setAttribute("aria-pressed", String(buttons[i].getAttribute("data-theme-choice") === current()));
  }
  function choose(value) {
    if (value === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", value);
    try {
      if (value === "auto") localStorage.removeItem("theme");
      else localStorage.setItem("theme", value);
    } catch (error) {
      // Storage refused: the choice lasts for this page only.
    }
    paint();
  }
  if (window.matchMedia) window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", paint);
  document.addEventListener("DOMContentLoaded", function () {
    var header = document.querySelector(".site-header");
    if (header && typeof ResizeObserver !== "undefined") {
      var measureHeader = function () {
        root.style.setProperty("--header-height", header.getBoundingClientRect().height + "px");
      };
      measureHeader();
      new ResizeObserver(measureHeader).observe(header);
    }
    var group = document.getElementById("theme-switch");
    if (group) group.hidden = false;
    var buttons = document.querySelectorAll("[data-theme-choice]");
    for (var i = 0; i < buttons.length; i++)
      buttons[i].addEventListener("click", function (event) {
        choose(event.currentTarget.getAttribute("data-theme-choice"));
      });
    paint();
  });
})();

/*
 * The header's account link says "my account" while the browser holds an open session, so nobody leaves it signed in
 * without a sign. The session cookie goes to the API only, so the page reads this from storage.
 */
(function () {
  function accountOpen() {
    try {
      return (
        Boolean(sessionStorage.getItem("petitions-unlock")) ||
        Number(localStorage.getItem("petitions-session")) > Date.now()
      );
    } catch (error) {
      // Storage refused: the link keeps "sign in", which leads to the same page.
      return false;
    }
  }
  function reflect() {
    var open = accountOpen();
    var links = document.querySelectorAll(".nav-account");
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      if (!link.hasAttribute("data-signed-out")) link.setAttribute("data-signed-out", link.textContent || "");
      link.textContent = link.getAttribute(open ? "data-account" : "data-signed-out");
    }
  }
  document.addEventListener("DOMContentLoaded", reflect);
  // This tab's account opened or closed, or its session started or ended (page scripts say so).
  document.addEventListener("petitions-account", reflect);
  // Another tab signed in or out.
  window.addEventListener("storage", reflect);
  // Another tab signed out: this tab's sealed unlock no longer opens, on a page without the account code too.
  if (typeof BroadcastChannel !== "undefined")
    new BroadcastChannel("petitions-sign-out").addEventListener("message", function () {
      try {
        sessionStorage.removeItem("petitions-unlock");
      } catch (error) {
        // Storage refused: there was no unlock to drop.
      }
      reflect();
    });
})();

/* The welcome tour (views/tour.ts): opens by itself once per browser on the home page, else from a petition's link. */
(function () {
  document.addEventListener("DOMContentLoaded", function () {
    var dialog = document.getElementById("tour");
    if (!dialog || !dialog.showModal) return;
    var steps = dialog.querySelectorAll("section");
    function show(index) {
      for (var i = 0; i < steps.length; i++) steps[i].inert = i !== index;
      steps[index].querySelector(".stack").focus();
    }
    function open() {
      show(0);
      dialog.showModal();
      // The sealed sample's script (pages/tour.ts), once and not for a visitor who asked for less motion.
      var asset = document.getElementById("tour-script");
      if (!asset || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      asset.remove();
      var script = document.createElement("script");
      script.src = asset.getAttribute("data-src");
      script.integrity = asset.getAttribute("data-integrity");
      document.head.append(script);
    }
    dialog.addEventListener("click", function (event) {
      var next = event.target.closest("[data-step]");
      if (next) show(Number(next.getAttribute("data-step")));
    });
    dialog.addEventListener("close", function () {
      try {
        localStorage.setItem("petitions-tour", "seen");
      } catch (error) {
        // Storage refused: the tour may open again on the next visit.
      }
    });
    var link = document.getElementById("tour-open");
    if (link)
      link.addEventListener("click", function (event) {
        event.preventDefault();
        open();
      });
    try {
      if (dialog.hasAttribute("data-first-visit") && !localStorage.getItem("petitions-tour")) open();
    } catch (error) {
      // Storage refused: with nothing to remember it by, the tour does not open by itself.
    }
  });
})();
