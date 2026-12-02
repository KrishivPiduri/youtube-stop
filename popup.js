const STORAGE_KEY = "readingItems";
const CATEGORY_KEY = "readingCategories";
const LEGACY_KEY = "activities";

const form = document.getElementById("item-form");
const typeInput = document.getElementById("item-type");
const titleInput = document.getElementById("item-title");
const urlInput = document.getElementById("item-url");
const deadlineInput = document.getElementById("item-deadline");
const itemCategoryInput = document.getElementById("item-category");
const itemList = document.getElementById("item-list");
const emptyMessage = document.getElementById("empty-message");
const saveCurrentButton = document.getElementById("save-current-button");
const categoryForm = document.getElementById("category-form");
const categoryNameInput = document.getElementById("category-name");
const categoryParentInput = document.getElementById("category-parent");
let itemTree = null;

async function getItems() {
    const result = await chrome.storage.local.get([STORAGE_KEY, LEGACY_KEY]);
    if (result[STORAGE_KEY]) {
        const items = result[STORAGE_KEY];
        let changed = false;
        if (items.some((item, index) => !Number.isFinite(item.order) || item.order !== index)) {
            items.forEach((item, index) => item.order = index);
            changed = true;
        }
        const groups = new Map();
        items.forEach(item => {
            const categoryId = item.categoryId || "";
            if (!groups.has(categoryId)) groups.set(categoryId, []);
            groups.get(categoryId).push(item);
        });
        groups.forEach(group => {
            group.sort((a, b) => (a.siblingOrder ?? a.order ?? 0) - (b.siblingOrder ?? b.order ?? 0));
            group.forEach((item, index) => {
                if (!Number.isFinite(item.siblingOrder)) {
                    item.siblingOrder = index;
                    changed = true;
                }
            });
        });
        if (changed) await chrome.storage.local.set({ [STORAGE_KEY]: items });
        return items;
    }
    const migrated = (result[LEGACY_KEY] || []).map((activity, index) => ({
        id: activity.id || crypto.randomUUID(), type: "task", title: activity.text, url: "", deadline: "",
        metadata: "", createdAt: Date.now(), order: index, categoryId: ""
    }));
    if (migrated.length) await chrome.storage.local.set({ [STORAGE_KEY]: migrated });
    return migrated;
}

async function saveItems(items) {
    await chrome.storage.local.set({ [STORAGE_KEY]: items });
}

async function getCategories() {
    const result = await chrome.storage.local.get(CATEGORY_KEY);
    const categories = result[CATEGORY_KEY] || [];
    const groups = new Map();
    categories.forEach(category => {
        const parentId = category.parentId || "";
        if (!groups.has(parentId)) groups.set(parentId, []);
        groups.get(parentId).push(category);
    });
    let changed = false;
    categories.forEach(category => {
        if (typeof category.collapsed !== "boolean") {
            category.collapsed = true;
            changed = true;
        }
    });
    groups.forEach(group => {
        group.sort((a, b) => (a.siblingOrder ?? a.order ?? 0) - (b.siblingOrder ?? b.order ?? 0));
        group.forEach((category, index) => {
            if (!Number.isFinite(category.siblingOrder)) {
                category.siblingOrder = index;
                changed = true;
            }
        });
    });
    if (changed) await chrome.storage.local.set({ [CATEGORY_KEY]: categories });
    return categories;
}

async function saveCategories(categories) {
    await chrome.storage.local.set({ [CATEGORY_KEY]: categories });
}

async function addItem(item) {
    const [items, categories] = await Promise.all([getItems(), getCategories()]);
    const nextOrder = items.reduce((max, existing) => Math.max(max, Number.isFinite(existing.order) ? existing.order : -1), -1) + 1;
    const categoryId = item.categoryId || "";
    const siblingItems = items.filter(existing => (existing.categoryId || "") === categoryId);
    const siblingCategories = categories.filter(existing => (existing.parentId || "") === categoryId);
    const nextSiblingOrder = Math.max(
        -1,
        ...siblingItems.map(existing => Number.isFinite(existing.siblingOrder) ? existing.siblingOrder : -1),
        ...siblingCategories.map(existing => Number.isFinite(existing.siblingOrder) ? existing.siblingOrder : -1)
    ) + 1;
    items.push({ id: crypto.randomUUID(), createdAt: Date.now(), order: nextOrder, siblingOrder: nextSiblingOrder, categoryId: "", ...item });
    await saveItems(items);
}

function formatDeadline(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : `Due ${date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
}

function creatorsText(creators) {
    if (!Array.isArray(creators) || !creators.length) return "";
    return creators.slice(0, 3).map(c => c.lastName || c.firstName || "").filter(Boolean).join(", ");
}

function getYouTubeVideoId(url) {
    try {
        const parsed = new URL(url);
        if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1).split("/")[0] || "";
        if (parsed.hostname.endsWith("youtube.com")) {
            if (parsed.pathname === "/watch") return parsed.searchParams.get("v") || "";
            const parts = parsed.pathname.split("/");
            if (["embed", "shorts", "live"].includes(parts[1])) return parts[2] || "";
        }
    } catch (_) {}
    return "";
}

async function getYouTubeDetails(url) {
    const id = getYouTubeVideoId(url);
    if (!id) return {};
    const details = { videoId: id, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` };
    try {
        const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
        if (response.ok) {
            const data = await response.json();
            details.channel = data.author_name || "";
            details.title = data.title || "";
            if (data.thumbnail_url) details.thumbnail = data.thumbnail_url;
        }
    } catch (_) {}
    return details;
}

async function translateUrl(url) {
    const response = await fetch("http://127.0.0.1:1969/web", { method: "POST", headers: { "Content-Type": "text/plain" }, body: url });
    if (!response.ok) throw new Error(`Zotero translation failed (${response.status})`);
    const data = await response.json();
    const item = Array.isArray(data) ? data.find(entry => entry.itemType && entry.itemType !== "note") : null;
    if (!item) throw new Error("No item returned by Zotero");
    const authors = creatorsText(item.creators);
    return { title: item.title || url, metadata: [authors, item.date, item.extra || item.DOI || item.archiveID].filter(Boolean).join(" · "), zotero: item };
}

async function refreshCategoryControls() {
    const categories = await getCategories();
    const options = [];

    function addOptions(parentId, depth) {
        categories.filter(category => (category.parentId || "") === parentId)
            .sort((a, b) => (a.order || 0) - (b.order || 0))
            .forEach(category => {
                options.push({ id: category.id, name: `${"— ".repeat(depth)}${category.name}` });
                addOptions(category.id, depth + 1);
            });
    }
    addOptions("", 0);

    itemCategoryInput.replaceChildren(new Option("Uncategorized", ""));
    categoryParentInput.replaceChildren(new Option("Top level", ""));
    options.forEach(option => {
        itemCategoryInput.add(new Option(option.name, option.id));
        categoryParentInput.add(new Option(option.name, option.id));
    });
}

categoryForm.addEventListener("submit", async event => {
    event.preventDefault();
    const name = categoryNameInput.value.trim();
    if (!name) return;
    const categories = await getCategories();
    const parentId = categoryParentInput.value || "";
    const siblingCategories = categories.filter(category => (category.parentId || "") === parentId);
    const siblingItems = (await getItems()).filter(item => (item.categoryId || "") === parentId);
    const siblingCount = Math.max(
        -1,
        ...siblingCategories.map(category => Number.isFinite(category.siblingOrder) ? category.siblingOrder : -1),
        ...siblingItems.map(item => Number.isFinite(item.siblingOrder) ? item.siblingOrder : -1)
    ) + 1;
    categories.push({ id: crypto.randomUUID(), name, parentId, order: siblingCount, siblingOrder: siblingCount, collapsed: true });
    await saveCategories(categories);
    categoryNameInput.value = "";
    await renderItems();
    await refreshCategoryControls();
});

saveCurrentButton.addEventListener("click", async () => {
    saveCurrentButton.disabled = true;
    saveCurrentButton.textContent = "Saving…";
    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.url) throw new Error("Could not read the active tab");
        let item;
        if (/^https?:\/\/([^/]+\.)?youtube\.com\//.test(tab.url) || /^https?:\/\/youtu\.be\//.test(tab.url)) {
            const video = await getYouTubeDetails(tab.url);
            item = { type: "video", title: video.title || tab.title || "YouTube video", url: tab.url, deadline: "", metadata: video.channel || "YouTube", thumbnail: video.thumbnail, videoId: video.videoId, categoryId: itemCategoryInput.value || "" };
        } else {
            try {
                const translated = await translateUrl(tab.url);
                item = { type: "article", title: translated.title, url: translated.url || tab.url, deadline: "", metadata: translated.metadata, zotero: translated.zotero, categoryId: itemCategoryInput.value || "" };
            } catch (_) {
                item = { type: "article", title: tab.title || "Untitled article", url: tab.url, deadline: "", metadata: "Saved link", categoryId: itemCategoryInput.value || "" };
            }
        }
        await addItem(item);
    } finally {
        saveCurrentButton.disabled = false;
        saveCurrentButton.textContent = "Save current page";
    }
});

form.addEventListener("submit", async event => {
    event.preventDefault();
    const title = titleInput.value.trim();
    if (!title) return;
    const url = urlInput.value.trim();
    let details = {};
    if (typeInput.value === "video" && url) details = await getYouTubeDetails(url);
    await addItem({
        type: typeInput.value, title: details.title || title, url, deadline: deadlineInput.value,
        metadata: typeInput.value === "task" ? "Task" : typeInput.value === "video" ? details.channel || "YouTube" : "Saved link",
        thumbnail: details.thumbnail || "", videoId: details.videoId || "", categoryId: itemCategoryInput.value || ""
    });
    form.reset();
});

async function deleteItem(id) {
    await saveItems((await getItems()).filter(item => item.id !== id));
}

async function renderItems() {
    const [items, categories] = await Promise.all([getItems(), getCategories()]);
    items.forEach((item, index) => { if (!Number.isFinite(item.order)) item.order = index; });
    items.sort((a, b) => (a.order || 0) - (b.order || 0));
    emptyMessage.hidden = items.length !== 0;

    const itemsByCategory = new Map();
    items.forEach(item => {
        const categoryId = item.categoryId || "";
        if (!itemsByCategory.has(categoryId)) itemsByCategory.set(categoryId, []);
        itemsByCategory.get(categoryId).push(item);
    });

    function itemNode(item) {
        return {
            id: `item:${item.id}`,
            name: item.title,
            kind: "item",
            itemId: item.id,
            item,
            children: []
        };
    }

    function mixedChildren(parentId) {
        const childCategories = categories
            .filter(category => (category.parentId || "") === parentId)
            .map(category => ({ kind: "category", siblingOrder: category.siblingOrder ?? category.order ?? 0, category }));
        const childItems = (itemsByCategory.get(parentId) || [])
            .map(item => ({ kind: "item", siblingOrder: item.siblingOrder ?? item.order ?? 0, item }));
        return [...childCategories, ...childItems]
            .sort((a, b) => a.siblingOrder - b.siblingOrder)
            .map(entry => entry.kind === "category" ? categoryNode(entry.category) : itemNode(entry.item));
    }

    function categoryNode(category) {
        return {
            id: `category:${category.id}`,
            name: category.name,
            kind: "category",
            categoryId: category.id,
            children: mixedChildren(category.id)
        };
    }

    const topEntries = categories
        .filter(category => !(category.parentId || ""))
        .map(category => ({ kind: "category", siblingOrder: category.siblingOrder ?? category.order ?? 0, category }));

    const rootItems = (itemsByCategory.get("") || [])
        .map(item => ({ kind: "item", siblingOrder: item.siblingOrder ?? item.order ?? 0, item }));

    const data = [...topEntries, ...rootItems]
        .sort((a, b) => a.siblingOrder - b.siblingOrder)
        .map(entry => entry.kind === "category" ? categoryNode(entry.category) : itemNode(entry.item));

    if (itemTree) itemTree.deinit();
    itemTree = new TreeElement({
        htmlElement: itemList,
        data,
        dragAndDrop: true,
        autoOpen: false,
        showEmptyFolder: true,
        startDndDelay: 150,
        selectable: false,
        onCanMove: node => node.kind === "item" || node.kind === "category",
        onCanMoveTo: (movedNode, targetNode, position) => {
            if (movedNode.id === targetNode.id) return false;
            if (movedNode.kind === "category") {
                let ancestor = targetNode;
                while (ancestor) {
                    if (ancestor.id === movedNode.id) return false;
                    ancestor = ancestor.getParent();
                }
                return targetNode.kind === "category" || (targetNode.kind === "item" && position !== "inside");
            }
            if (movedNode.kind === "item") {
                return targetNode.kind === "category" || targetNode.kind === "item";
            }
            return false;
        },
        onIsMoveHandle: element => element.classList.contains("item-drag-handle") || element.classList.contains("category-drag-handle"),
        onCreateLi: (node, li) => {
            li.classList.add(node.kind === "item" ? "item-tree-row" : "category-tree-folder-row");

            if (node.kind !== "item") {
                const rowElement = li.querySelector(".tree-element-element") || li;
                const handle = document.createElement("span");
                handle.className = "category-drag-handle drag-handle";
                handle.title = "Drag to reorder or nest";
                handle.textContent = "⠿";
                rowElement.prepend(handle);

                const count = document.createElement("span");
                count.className = "category-item-count";
                count.textContent = String(node.children?.filter(child => child.kind === "item").length || 0);

                if (node.categoryId) {
                    const remove = document.createElement("button");
                    remove.type = "button";
                    remove.className = "category-delete";
                    remove.textContent = "Delete";
                    remove.addEventListener("click", async event => {
                        event.stopPropagation();
                        const existingCategories = await getCategories();
                        const removedIds = new Set();
                        function collect(id) {
                            removedIds.add(id);
                            existingCategories.filter(existing => existing.parentId === id)
                                .forEach(child => collect(child.id));
                        }
                        collect(node.categoryId);
                        const updated = existingCategories.filter(existing => !removedIds.has(existing.id));
                        const items = await getItems();
                        items.forEach(item => {
                            if (removedIds.has(item.categoryId)) item.categoryId = "";
                        });
                        await saveCategories(updated);
                        await saveItems(items);
                        await renderItems();
                        await refreshCategoryControls();
                    });
                    rowElement.append(count, remove);
                } else {
                    rowElement.appendChild(count);
                }
                return;
            }

            const item = node.item;
            const titleElement = li.querySelector(".tree-element-title");
            if (titleElement) titleElement.remove();

            const rowElement = li.querySelector(".tree-element-element") || li;
            rowElement.replaceChildren();

            const handle = document.createElement("span");
            handle.className = "item-drag-handle drag-handle";
            handle.title = "Drag to reorder or move category";
            handle.textContent = "⠿";

            const main = document.createElement("div");
            main.className = "item-main";
            if (item.type === "video") {
                let thumbnail = item.thumbnail;
                if (!thumbnail) {
                    const videoId = item.videoId || getYouTubeVideoId(item.url);
                    if (videoId) thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
                }
                if (thumbnail) {
                    const image = document.createElement("img");
                    image.className = "popup-thumbnail";
                    image.src = thumbnail;
                    image.alt = "";
                    image.loading = "lazy";
                    main.appendChild(image);
                }
            }

            const title = item.url ? document.createElement("a") : document.createElement("span");
            title.className = "item-title";
            title.textContent = item.title;
            if (item.url) {
                title.href = item.url;
                title.target = "_blank";
                title.rel = "noopener noreferrer";
            }

            const meta = document.createElement("div");
            meta.className = "item-meta";
            meta.textContent = [item.metadata, formatDeadline(item.deadline)].filter(Boolean).join(" · ") || (item.type === "task" ? "Task" : "Reading item");
            main.append(title, meta);

            const actions = document.createElement("div");
            actions.className = "item-actions";
            const done = document.createElement("button");
            done.className = "done-button";
            done.textContent = "Done";
            done.addEventListener("click", () => deleteItem(item.id));
            const remove = document.createElement("button");
            remove.className = "delete-button";
            remove.textContent = "Delete";
            remove.addEventListener("click", () => deleteItem(item.id));
            actions.append(done, remove);

            rowElement.append(handle, main, actions);
        }
    });
}

itemList.addEventListener("tree.move", async event => {
    event.preventDefault();
    const moveInfo = event.detail.moveInfo;
    moveInfo.doMove();

    const [items, categories] = await Promise.all([getItems(), getCategories()]);
    const itemMap = new Map(items.map(item => [item.id, item]));
    const categoryMap = new Map(categories.map(category => [category.id, category]));
    const ordered = [];
    const updatedCategories = [];

    function walk(nodes, categoryId = "", siblingOffset = 0) {
        nodes.forEach((node, siblingIndex) => {
            const siblingOrder = siblingOffset + siblingIndex;
            if (node.kind === "item") {
                const item = itemMap.get(node.itemId);
                if (item) {
                    item.categoryId = categoryId;
                    item.siblingOrder = siblingOrder;
                    ordered.push(item);
                }
            } else if (node.kind === "category" && node.categoryId) {
                const category = categoryMap.get(node.categoryId);
                if (category) {
                    updatedCategories.push({
                        ...category,
                        parentId: categoryId,
                        order: siblingOrder,
                        siblingOrder
                    });
                }
                walk(node.children || [], node.categoryId);
            } else if (node.kind === "category") {
                walk(node.children || [], "", siblingOrder);
            }
        });
    }

    walk(itemTree.getTree().children || []);
    const seen = new Set(ordered.map(item => item.id));
    items.forEach(item => {
        if (!seen.has(item.id)) ordered.push(item);
    });
    ordered.forEach((item, index) => item.order = index);
    await Promise.all([saveItems(ordered), saveCategories(updatedCategories)]);
    await refreshCategoryControls();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && (changes[STORAGE_KEY] || changes[CATEGORY_KEY] || changes[LEGACY_KEY])) {
        renderItems();
        refreshCategoryControls();
    }
});

Promise.all([renderItems(), refreshCategoryControls()]);

