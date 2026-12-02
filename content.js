const STORAGE_KEY = "readingItems";
const CATEGORY_KEY = "readingCategories";
let currentItems = [];
let currentCategories = [];
let hasLoadedInitialCategories = false;

function isExtensionContextError(error) {
    const message = error instanceof Error ? error.message : String(error || "");
    return /Extension context invalidated|context invalidated|Could not establish connection|Receiving end does not exist|message channel closed/i.test(message);
}

function getReadingListMount() {
    if (location.pathname === "/watch" || location.pathname.startsWith("/watch/")) {
        return document.querySelector("#secondary-inner") || null;
    }
    if (location.pathname === "/") {
        return document.body;
    }
    return null;
}

function reloadPageAfterExtensionError(error) {
    if (!isExtensionContextError(error)) return false;
    try {
        const lastReload = Number(sessionStorage.getItem("reading-list-reload-time") || "0");
        if (Date.now() - lastReload < 5000) return true;
        sessionStorage.setItem("reading-list-reload-time", String(Date.now()));
    } catch (_) {}
    window.location.reload();
    return true;
}

async function loadItems() {
    let result;
    try {
        result = await chrome.storage.local.get([STORAGE_KEY, CATEGORY_KEY]);
    } catch (error) {
        if (!reloadPageAfterExtensionError(error)) console.warn("Reading list reload failed:", error);
        return;
    }
    currentItems = result[STORAGE_KEY] || [];

    const storedCategories = result[CATEGORY_KEY] || [];
    if (!hasLoadedInitialCategories) {
        hasLoadedInitialCategories = true;
        const collapsedCategories = storedCategories.map(category => ({ ...category, collapsed: true }));
        currentCategories = collapsedCategories;
        if (storedCategories.some(category => category.collapsed !== true)) {
            try {
                await chrome.storage.local.set({ [CATEGORY_KEY]: collapsedCategories });
            } catch (error) {
                if (!reloadPageAfterExtensionError(error)) console.warn("Reading list update failed:", error);
                return;
            }
        }
    } else {
        currentCategories = storedCategories.map(category => ({
            ...category,
            collapsed: typeof category.collapsed === "boolean" ? category.collapsed : true
        }));
    }
    renderPanel();
    scanRecommendations();
}

function formatDeadline(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function getDomain(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); }
    catch (_) { return ""; }
}

function getYouTubeThumbnail(item) {
    if (item.thumbnail) return item.thumbnail;
    if (!item.videoId && item.url) {
        try {
            const parsed = new URL(item.url);
            if (parsed.hostname === "youtu.be") item.videoId = parsed.pathname.slice(1);
            else if (parsed.hostname.endsWith("youtube.com") && parsed.pathname === "/watch") item.videoId = parsed.searchParams.get("v") || "";
        } catch (_) {}
    }
    return item.videoId ? `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg` : "";
}

function getRecommendationData(container) {
    const link = container.querySelector('a[href*="/watch?v="]');
    if (!link) return null;

    let url;
    try { url = new URL(link.getAttribute("href"), location.origin); }
    catch (_) { return null; }

    const videoId = url.searchParams.get("v") || "";
    if (!videoId) return null;

    const heading = container.querySelector("h3[title], .ytLockupMetadataViewModelTitle");
    const title = heading?.getAttribute("title") || heading?.textContent?.trim() || "YouTube video";

    const channelLink = container.querySelector('a[href^="/@"]');
    const channel = channelLink?.textContent?.trim() || "YouTube";

    const thumbnail = container.querySelector(".ytThumbnailViewModelImage img")?.getAttribute("src")
        || `https://i.ytimg.com/vi/${videoId}/hq720.jpg`;

    return {
        type: "video",
        title,
        url: `${location.origin}/watch?v=${videoId}`,
        deadline: "",
        metadata: channel,
        thumbnail,
        videoId,
        categoryId: ""
    };
}

async function saveRecommendation(data, button) {
    try {
        const result = await chrome.storage.local.get([STORAGE_KEY, CATEGORY_KEY]);
        const items = result[STORAGE_KEY] || [];
        if (items.some(item => item.videoId === data.videoId || item.url === data.url)) {
            button.textContent = "Saved";
            button.disabled = true;
            return;
        }

        const categories = result[CATEGORY_KEY] || [];
        const rootItems = items.filter(item => !item.categoryId);
        const rootCategories = categories.filter(category => !category.parentId);
        const nextOrder = items.reduce((max, item) => Math.max(max, Number.isFinite(item.order) ? item.order : -1), -1) + 1;
        const siblingOrder = Math.max(
            -1,
            ...rootItems.map(item => Number.isFinite(item.siblingOrder) ? item.siblingOrder : -1),
            ...rootCategories.map(category => Number.isFinite(category.siblingOrder) ? category.siblingOrder : -1)
        ) + 1;

        items.push({
            id: crypto.randomUUID(),
            createdAt: Date.now(),
            order: nextOrder,
            siblingOrder,
            ...data
        });
        await chrome.storage.local.set({ [STORAGE_KEY]: items });
        button.textContent = "Saved";
        button.disabled = true;
    } catch (error) {
        if (!reloadPageAfterExtensionError(error)) console.warn("Could not add YouTube recommendation:", error);
    }
}

function scanRecommendations() {
    const containers = document.querySelectorAll("ytd-rich-item-renderer, yt-lockup-view-model");
    containers.forEach(container => {
        if (container.matches("yt-lockup-view-model") && container.closest("ytd-rich-item-renderer")) return;

        const data = getRecommendationData(container);
        if (!data) return;

        const host = container.querySelector(".ytLockupViewModelHost") || container;
        const titleContainer = container.querySelector("h3.ytLockupMetadataViewModelHeadingReset")
            || container.querySelector("h3[title]")
            || container.querySelector(".ytLockupMetadataViewModelTextContainer")
            || container.querySelector(".ytLockupMetadataViewModelHeadingReset")
            || host;

        container.querySelectorAll("button.rl-save-recommendation").forEach(existing => {
            if (existing.parentElement !== titleContainer) existing.remove();
        });

        let button = titleContainer.querySelector("button.rl-save-recommendation");
        if (!button) {
            button = document.createElement("button");
            button.type = "button";
            button.className = "rl-save-recommendation";
            button.textContent = "Add";
            button.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                void saveRecommendation(data, button);
            });
            titleContainer.appendChild(button);
        }

        if (currentItems.some(item => item.videoId === data.videoId || item.url === data.url)) {
            button.textContent = "Saved";
            button.disabled = true;
        }
    });
}

function createCard(item) {
    const zotero = item.zotero || {};
    const row = document.createElement("li");
    row.className = "rl-card";

    const link = item.url ? document.createElement("a") : document.createElement("div");
    link.className = "rl-link";
    if (item.url) { link.href = item.url; link.target = "_blank"; link.rel = "noopener noreferrer"; }

    if (item.type === "video") {
        const thumbnail = getYouTubeThumbnail(item);
        if (thumbnail) {
            const image = document.createElement("img");
            image.className = "rl-thumbnail";
            image.src = thumbnail;
            image.alt = "";
            image.loading = "lazy";
            link.appendChild(image);
        }
    }

    const top = document.createElement("div");
    top.className = "rl-card-top";
    const badge = document.createElement("span");
    badge.className = `rl-badge rl-badge-${item.type || "article"}`;
    badge.textContent = item.type === "video" ? "Video" : item.type === "task" ? "Task" : (zotero.itemType || "Article");
    top.appendChild(badge);

    const source = getDomain(item.url);
    if (source) {
        const sourceLabel = document.createElement("span");
        sourceLabel.className = "rl-source";
        sourceLabel.textContent = source;
        top.appendChild(sourceLabel);
    }

    const title = document.createElement("span");
    title.className = "rl-title";
    title.textContent = item.title;

    const details = document.createElement("div");
    details.className = "rl-details";
    const detailText = [item.metadata, formatDeadline(item.deadline)].filter(Boolean).join(" · ");
    if (detailText) details.textContent = detailText;

    const abstract = document.createElement("p");
    abstract.className = "rl-abstract";
    const summary = zotero.abstractNote || (item.type === "video" ? "Saved YouTube video" : item.type === "task" ? "Scheduled task" : "Open to read or continue this item later.");
    abstract.textContent = summary.length > 220 ? `${summary.slice(0, 217).trim()}…` : summary;

    link.append(top, title);
    if (detailText) link.appendChild(details);
    link.appendChild(abstract);

    const footer = document.createElement("div");
    footer.className = "rl-card-footer";
    const open = document.createElement("span");
    open.className = "rl-open";
    open.textContent = item.url ? "Open ↗" : "Saved";

    const done = document.createElement("button");
    done.className = "rl-done";
    done.type = "button";
    done.textContent = "Mark done";
    done.addEventListener("click", async () => {
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const items = (result[STORAGE_KEY] || []).filter(existing => existing.id !== item.id);
            await chrome.storage.local.set({ [STORAGE_KEY]: items });
        } catch (error) {
            if (!reloadPageAfterExtensionError(error)) console.warn("Could not mark item done:", error);
        }
    });
    footer.append(open, done);
    row.append(link, footer);
    return row;
}

function renderPanel() {
    const mount = getReadingListMount();
    let panel = document.querySelector("#reading-list-panel");

    if (!mount) {
        if (panel) panel.remove();
        return;
    }

    if (!panel) panel = document.createElement("div");
    panel.id = "reading-list-panel";
    panel.classList.toggle("rl-home-panel", location.pathname === "/");
    if (panel.parentElement !== mount) {
        if (location.pathname === "/") mount.appendChild(panel);
        else mount.prepend(panel);
    }
    panel.replaceChildren();

    const header = document.createElement("div");
    header.className = "rl-header";
    const heading = document.createElement("h3");
    heading.textContent = "Reading List";
    const actions = document.createElement("div");
    actions.className = "rl-header-actions";
    const count = document.createElement("span");
    count.className = "rl-count";
    count.textContent = `${currentItems.length} saved`;
    const reload = document.createElement("button");
    reload.type = "button";
    reload.className = "rl-reload";
    reload.textContent = "Reload";
    reload.title = "Reload reading list data";
    reload.addEventListener("click", async () => {
        reload.disabled = true;
        reload.textContent = "Reloading…";
        try {
            await loadItems();
        } catch (error) {
            reloadPageAfterExtensionError(error);
        } finally {
            reload.disabled = false;
            reload.textContent = "Reload";
        }
    });
    actions.append(count, reload);
    header.append(heading, actions);
    panel.appendChild(header);

    if (!currentItems.length) {
        const empty = document.createElement("div");
        empty.className = "rl-empty";
        empty.textContent = "Save something interesting — it will appear here.";
        panel.appendChild(empty);
        return;
    }

    const body = document.createElement("div");
    body.className = "rl-scroll";

    function appendItems(container, categoryId, depth) {
        const items = currentItems.filter(item => (item.categoryId || "") === categoryId)
            .sort((a, b) => (a.siblingOrder ?? a.order ?? 0) - (b.siblingOrder ?? b.order ?? 0));
        if (!items.length) return;
        const list = document.createElement("ul");
        list.className = "rl-list";
        list.style.marginLeft = `${Math.max(0, depth * 10)}px`;
        items.forEach(item => list.appendChild(createCard(item)));
        container.appendChild(list);
    }

    function renderCategory(category, container, depth) {
        const section = document.createElement("section");
        section.className = "rl-category";

        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "rl-category-toggle";
        toggle.style.paddingLeft = `${12 + depth * 10}px`;

        const arrow = document.createElement("span");
        arrow.className = "rl-category-arrow";
        arrow.textContent = category.collapsed ? "›" : "⌄";
        const name = document.createElement("span");
        name.className = "rl-category-name";
        name.textContent = category.name;
        const childCount = document.createElement("span");
        childCount.className = "rl-category-count";
        function countItems(categoryId) {
            const direct = currentItems.filter(item => (item.categoryId || "") === categoryId).length;
            return direct + currentCategories
                .filter(child => (child.parentId || "") === categoryId)
                .reduce((total, child) => total + countItems(child.id), 0);
        }
        childCount.textContent = countItems(category.id);
        toggle.append(arrow, name, childCount);

        toggle.addEventListener("click", async () => {
            try {
                const result = await chrome.storage.local.get(CATEGORY_KEY);
                const categories = result[CATEGORY_KEY] || [];
                const target = categories.find(existing => existing.id === category.id);
                if (target) target.collapsed = !target.collapsed;
                await chrome.storage.local.set({ [CATEGORY_KEY]: categories });
            } catch (error) {
                if (!reloadPageAfterExtensionError(error)) console.warn("Could not toggle category:", error);
            }
        });
        section.appendChild(toggle);

        if (!category.collapsed) {
            const children = document.createElement("div");
            children.className = "rl-category-children";
            children.style.setProperty("--rl-depth", String(depth + 1));

            const childCategories = currentCategories
                .filter(child => (child.parentId || "") === category.id)
                .map(child => ({
                    kind: "category",
                    siblingOrder: child.siblingOrder ?? child.order ?? 0,
                    value: child
                }));
            const childItems = currentItems
                .filter(item => (item.categoryId || "") === category.id)
                .map(item => ({
                    kind: "item",
                    siblingOrder: item.siblingOrder ?? item.order ?? 0,
                    value: item
                }));

            [...childCategories, ...childItems]
                .sort((a, b) => a.siblingOrder - b.siblingOrder)
                .forEach(entry => {
                    if (entry.kind === "category") renderCategory(entry.value, children, depth + 1);
                    else {
                        const list = document.createElement("ul");
                        list.className = "rl-list";
                        list.style.marginLeft = `${(depth + 1) * 10}px`;
                        list.appendChild(createCard(entry.value));
                        children.appendChild(list);
                    }
                });
            section.appendChild(children);
        }
        container.appendChild(section);
    }

    const topEntries = currentCategories
        .filter(category => !category.parentId)
        .map(category => ({
            kind: "category",
            siblingOrder: category.siblingOrder ?? category.order ?? 0,
            value: category
        }));

    currentItems
        .filter(item => !item.categoryId)
        .forEach(item => topEntries.push({
            kind: "item",
            siblingOrder: item.siblingOrder ?? item.order ?? 0,
            value: item
        }));

    topEntries
        .sort((a, b) => a.siblingOrder - b.siblingOrder)
        .forEach(entry => {
            if (entry.kind === "category") {
                renderCategory(entry.value, body, 0);
            } else {
                const list = document.createElement("ul");
                list.className = "rl-list";
                list.appendChild(createCard(entry.value));
                body.appendChild(list);
            }
        });

    panel.appendChild(body);
}

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && (changes[STORAGE_KEY] || changes[CATEGORY_KEY])) {
        loadItems().catch(error => reloadPageAfterExtensionError(error));
    }
});

window.addEventListener("unhandledrejection", event => {
    if (reloadPageAfterExtensionError(event.reason)) event.preventDefault();
});

loadItems();
scanRecommendations();
let recommendationScanQueued = false;
function queueRecommendationScan() {
    if (recommendationScanQueued) return;
    recommendationScanQueued = true;
    requestAnimationFrame(() => {
        recommendationScanQueued = false;
        scanRecommendations();
    });
}

const observer = new MutationObserver(() => {
    const mount = getReadingListMount();
    const panel = document.querySelector("#reading-list-panel");
    if (!mount) {
        if (panel) panel.remove();
    } else if (!panel || panel.parentElement !== mount) {
        renderPanel();
    }
    queueRecommendationScan();
});
observer.observe(document.documentElement, { childList: true, subtree: true });
window.addEventListener("yt-navigate-finish", () => {
    renderPanel();
    queueRecommendationScan();
});
window.addEventListener("popstate", () => {
    renderPanel();
    queueRecommendationScan();
});
