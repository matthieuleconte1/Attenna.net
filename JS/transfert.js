/*
 * Transfert de fichiers par code à 4 chiffres.
 * Envoi : réservation du code, puis chaque fichier part en flux (PUT) avec suivi
 * de progression. Réception : le code liste les fichiers, nginx les sert.
 * Un texte partagé voyage comme un fichier au nom réservé (TEXT_NAME) : la page de
 * réception le reconnaît et l'affiche au lieu de le proposer au téléchargement.
 */
const API = "/api/transfert";
const MAX_BYTES = 20 * 1024 ** 3; // 20 Go par envoi, comme le serveur
const TEXT_NAME = "Texte Pathfile.txt";
const MAX_TEXT_BYTES = 1024 ** 2; // au-delà, un fichier est plus adapté

const $ = (id) => document.getElementById(id);

// --- Utilitaires -----------------------------------------------------------

function formatSize(bytes) {
    if (bytes < 1024) return `${Math.round(bytes)} o`;
    const units = ["Ko", "Mo", "Go", "To"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value.toLocaleString("fr-FR", { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}

function formatDuration(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

async function readError(response) {
    try {
        const data = await response.json();
        return data.error || `Erreur ${response.status}`;
    } catch {
        return `Erreur ${response.status}`;
    }
}

/** Compte à rebours calé sur l'horloge du serveur. */
function startCountdown(element, expires, serverNow, onEnd) {
    const offset = serverNow - Date.now();
    const tick = () => {
        const left = (expires - (Date.now() + offset)) / 1000;
        element.textContent = formatDuration(left);
        if (left <= 0) {
            clearInterval(timer);
            onEnd?.();
        }
    };
    const timer = setInterval(tick, 1000);
    tick();
    return () => clearInterval(timer);
}

// --- Saisie du code : clavier physique ou pavé à la souris ------------------

function createCodeEntry(root, { onComplete, onChange } = {}) {
    let value = "";

    const field = document.createElement("div");
    field.className = "code-slots";

    const input = document.createElement("input");
    input.className = "code-input";
    input.type = "text";
    input.inputMode = "numeric";
    input.autocomplete = "one-time-code";
    input.maxLength = 4;
    input.pattern = "[0-9]*";
    input.setAttribute("aria-label", root.dataset.label || "Code");
    field.append(input);

    const slots = Array.from({ length: 4 }, () => {
        const slot = document.createElement("span");
        slot.className = "code-slot";
        slot.setAttribute("aria-hidden", "true");
        field.append(slot);
        return slot;
    });

    const pad = document.createElement("div");
    pad.className = "code-pad";
    const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"];
    for (const key of keys) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "code-key";
        button.dataset.key = key;
        if (key === "back") {
            button.setAttribute("aria-label", "Effacer le dernier chiffre");
            button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6-7z"></path><path d="m12 9.5 5 5M17 9.5l-5 5"></path></svg>';
        } else if (key === "clear") {
            button.setAttribute("aria-label", "Tout effacer");
            button.className += " code-key-muted";
            button.textContent = "C";
        } else {
            button.textContent = key;
        }
        pad.append(button);
    }

    root.append(field, pad);

    function render(pressedIndex = -1) {
        slots.forEach((slot, index) => {
            slot.textContent = value[index] ?? "";
            slot.classList.toggle("filled", index < value.length);
            slot.classList.toggle("current", index === value.length && root.classList.contains("focused"));
            if (index === pressedIndex) {
                slot.classList.remove("pop");
                void slot.offsetWidth;
                slot.classList.add("pop");
            }
        });
        input.value = value;
    }

    function set(next, { silent = false } = {}) {
        const previous = value;
        value = String(next).replace(/\D/g, "").slice(0, 4);
        render(value.length > previous.length ? value.length - 1 : -1);
        if (silent) return;
        onChange?.(value);
        if (value.length === 4 && previous.length !== 4) onComplete?.(value);
    }

    function press(key) {
        if (root.classList.contains("locked")) return;
        if (key === "back") set(value.slice(0, -1));
        else if (key === "clear") set("");
        else if (/^\d$/.test(key) && value.length < 4) set(value + key);
    }

    pad.addEventListener("click", (event) => {
        const button = event.target.closest(".code-key");
        if (!button) return;
        press(button.dataset.key);
        button.classList.remove("hit");
        void button.offsetWidth;
        button.classList.add("hit");
    });
    // Empêche le pavé de voler le focus (et d'ouvrir le clavier mobile).
    pad.addEventListener("mousedown", (event) => event.preventDefault());

    input.addEventListener("input", () => set(input.value));
    input.addEventListener("focus", () => { root.classList.add("focused"); render(); });
    input.addEventListener("blur", () => { root.classList.remove("focused"); render(); });
    field.addEventListener("click", () => input.focus());

    render();
    return {
        get value() { return value; },
        set: (next) => set(next, { silent: true }),
        press,
        clear: () => set("", { silent: true }),
        focus: () => input.focus({ preventScroll: true }),
        input,
        lock(locked) { root.classList.toggle("locked", locked); input.disabled = locked; },
        shake() {
            root.classList.remove("shake");
            void root.offsetWidth;
            root.classList.add("shake");
        },
    };
}

// --- Bascule Envoyer / Recevoir -------------------------------------------

const tabs = document.querySelectorAll(".transfer-switch [role=tab]");
const panels = { send: $("panel-send"), receive: $("panel-receive") };
let mode = "send";

function setMode(next, { focus = true } = {}) {
    mode = next;
    document.querySelector(".transfer-switch").dataset.mode = next;
    tabs.forEach((tab) => tab.setAttribute("aria-selected", String(tab.dataset.mode === next)));
    panels.send.hidden = next !== "send";
    panels.receive.hidden = next !== "receive";
    if (next === "receive" && focus && !receiveCode.value) receiveCode.focus();
    history.replaceState(null, "", next === "receive" ? "#recevoir" : location.pathname);
}

tabs.forEach((tab) => tab.addEventListener("click", () => setMode(tab.dataset.mode)));

// Chiffres tapés hors du champ : redirigés vers le code visible.
document.addEventListener("keydown", (event) => {
    // Dans la zone de texte, Entrée va à la ligne ; Ctrl/Cmd + Entrée envoie.
    if (event.target === textInput && !(event.key === "Enter" && (event.metaKey || event.ctrlKey))) return;
    if (event.key === "Enter" && mode === "send" && sendStep === "compose" && !sendButton.disabled) {
        sendButton.click();
        return;
    }
    if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey || event.altKey) return;
    const entry = mode === "send" ? (sendStep === "compose" ? sendCode : null) : (receiveResult.hidden ? receiveCode : null);
    if (!entry) return;
    if (/^\d$/.test(event.key) || event.key === "Backspace") {
        event.preventDefault();
        entry.press(event.key === "Backspace" ? "back" : event.key);
    }
});

// --- Envoi -----------------------------------------------------------------

const fileInput = $("file-input");
const dropzone = $("dropzone");
const fileList = $("file-list");
const textInput = $("text-input");
const sendButton = $("send-button");
const sendMessage = $("send-message");
let files = [];
let sendStep = "compose";
let currentXhr = null;
let cancelled = false;
let stopSendCountdown = null;

const sendCode = createCodeEntry($("send-code"), { onChange: updateSendState });

function showSendStep(step) {
    sendStep = step;
    panels.send.querySelectorAll("[data-step]").forEach((el) => { el.hidden = el.dataset.step !== step; });
}

/** Le texte saisi, sous forme de fichier (null si la zone est vide). */
function textFile() {
    return textInput.value.trim() ? new File([textInput.value], TEXT_NAME, { type: "text/plain" }) : null;
}

function updateSendState() {
    const text = textFile();
    let problem = "";
    if (text && text.size > MAX_TEXT_BYTES) problem = "Texte trop long (1 Mo maximum) : envoyez-le en fichier.";
    else if (files.reduce((sum, f) => sum + f.size, text?.size ?? 0) > MAX_BYTES) problem = "20 Go maximum par envoi.";
    sendMessage.textContent = problem;
    sendButton.disabled = Boolean(problem) || (files.length === 0 && !text) || sendCode.value.length !== 4;
}

textInput.addEventListener("input", updateSendState);

// Coller n'importe où : des fichiers rejoignent la liste, du texte va dans la zone.
document.addEventListener("paste", (event) => {
    if (mode !== "send" || sendStep !== "compose") return;
    const pastedText = event.clipboardData.getData("text/plain");
    if (event.clipboardData.files.length && !pastedText) {
        event.preventDefault();
        addFiles(event.clipboardData.files);
    } else if (pastedText && event.target !== textInput && event.target !== sendCode.input) {
        event.preventDefault();
        textInput.focus();
        textInput.setRangeText(pastedText, textInput.selectionStart, textInput.selectionEnd, "end");
        updateSendState();
    }
});

function renderFiles() {
    fileList.replaceChildren(...files.map((file, index) => {
        const item = document.createElement("li");
        item.className = "file-item";
        const name = document.createElement("span");
        name.className = "file-name";
        name.textContent = file.name;
        const size = document.createElement("span");
        size.className = "file-size";
        size.textContent = formatSize(file.size);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "file-remove";
        remove.setAttribute("aria-label", `Retirer ${file.name}`);
        remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"></path></svg>';
        remove.addEventListener("click", () => {
            files.splice(index, 1);
            renderFiles();
        });
        item.append(name, size, remove);
        return item;
    }));
    dropzone.classList.toggle("has-files", files.length > 0);
    updateSendState();
}

function addFiles(list) {
    for (const file of list) {
        if (!files.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified)) {
            files.push(file);
        }
    }
    renderFiles();
}

fileInput.addEventListener("change", () => {
    addFiles(fileInput.files);
    fileInput.value = "";
});

["dragenter", "dragover"].forEach((type) => dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.add("dragging");
}));
["dragleave", "drop"].forEach((type) => dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    if (type === "dragleave" && dropzone.contains(event.relatedTarget)) return;
    dropzone.classList.remove("dragging");
}));
dropzone.addEventListener("drop", (event) => addFiles(event.dataTransfer.files));
// Dépôt n'importe où sur la page en mode envoi.
document.addEventListener("dragover", (event) => {
    if (event.target === textInput && !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
});
document.addEventListener("drop", (event) => {
    if (event.target === textInput && !event.dataTransfer.files.length) return; // texte glissé
    event.preventDefault();
    if (mode === "send" && sendStep === "compose" && !dropzone.contains(event.target)) addFiles(event.dataTransfer.files);
});

$("random-code").addEventListener("click", () => {
    const digits = new Uint16Array(1);
    crypto.getRandomValues(digits);
    sendCode.set(String(digits[0] % 10000).padStart(4, "0"));
    updateSendState();
});

function uploadFile(token, file, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        currentXhr = xhr;
        xhr.open("PUT", `${API}/upload?token=${encodeURIComponent(token)}&name=${encodeURIComponent(file.name)}`);
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.upload.addEventListener("progress", (event) => onProgress(event.loaded));
        xhr.addEventListener("load", () => {
            let data = {};
            try { data = JSON.parse(xhr.responseText); } catch { /* corps vide */ }
            if (xhr.status >= 200 && xhr.status < 300) resolve(data);
            else reject(new Error(data.error || `Erreur ${xhr.status}`));
        });
        xhr.addEventListener("error", () => reject(new Error("Connexion interrompue.")));
        xhr.addEventListener("abort", () => reject(new Error("Envoi annulé.")));
        xhr.send(file);
    });
}

sendButton.addEventListener("click", async () => {
    if (sendButton.disabled) return;
    sendButton.disabled = true;
    sendMessage.textContent = "";

    let reservation;
    try {
        const response = await fetch(`${API}/reserve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: sendCode.value }),
        });
        if (!response.ok) throw new Error(await readError(response));
        reservation = await response.json();
    } catch (error) {
        updateSendState();
        sendMessage.textContent = error.message === "Failed to fetch" ? "Serveur injoignable." : error.message;
        sendCode.shake();
        return;
    }

    cancelled = false;
    $("progress-code").textContent = reservation.code;
    showSendStep("progress");

    const text = textFile();
    const items = text ? [text, ...files] : files;
    const total = items.reduce((sum, f) => sum + f.size, 0) || 1;
    const started = performance.now();
    let doneBytes = 0;
    let speed = 0;
    let lastSample = { time: started, bytes: 0 };
    let last;

    const update = (sent) => {
        const now = performance.now();
        if (now - lastSample.time > 400) {
            const instant = (sent - lastSample.bytes) / ((now - lastSample.time) / 1000);
            speed = speed ? speed * 0.6 + instant * 0.4 : instant;
            lastSample = { time: now, bytes: sent };
        }
        const percent = Math.min(100, (sent / total) * 100);
        $("progress-fill").style.transform = `scaleX(${percent / 100})`;
        $("progress-bar").setAttribute("aria-valuenow", String(Math.round(percent)));
        $("progress-percent").textContent = `${Math.floor(percent)} %`;
        if (speed > 0) {
            $("progress-speed").textContent = `${formatSize(speed)}/s`;
            $("progress-eta").textContent = `${formatDuration((total - sent) / speed)} restant`;
        }
    };

    try {
        for (const [index, file] of items.entries()) {
            const label = file === text ? "Texte" : file.name;
            $("progress-file").textContent = items.length > 1 ? `${index + 1}/${items.length} · ${label}` : label;
            last = await uploadFile(reservation.token, file, (loaded) => update(doneBytes + loaded));
            doneBytes += file.size;
            update(doneBytes);
        }
    } catch (error) {
        currentXhr = null;
        showSendStep("compose");
        updateSendState();
        sendMessage.textContent = cancelled ? "Envoi annulé." : error.message;
        return;
    }
    currentXhr = null;

    const seconds = (performance.now() - started) / 1000;
    $("done-code").textContent = reservation.code;
    const contents = [text && "Texte", files.length && `${files.length} fichier${files.length > 1 ? "s" : ""}`].filter(Boolean).join(" + ");
    // Pour un texte seul, le débit n'a pas de sens.
    $("done-summary").textContent = !files.length ? `${contents} · ${formatSize(doneBytes)}` : `${contents} · ${formatSize(doneBytes)} en ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s (${formatSize(doneBytes / Math.max(seconds, 0.001))}/s)`;
    showSendStep("done");
    stopSendCountdown?.();
    stopSendCountdown = startCountdown($("done-countdown"), last.expires, last.now, () => {
        $("done-summary").textContent = "Le code a expiré, le contenu a été effacé.";
    });
});

$("cancel-button").addEventListener("click", () => {
    cancelled = true;
    currentXhr?.abort();
});

$("new-send").addEventListener("click", () => {
    stopSendCountdown?.();
    files = [];
    textInput.value = "";
    renderFiles();
    sendCode.clear();
    updateSendState();
    showSendStep("compose");
});

$("send-code").addEventListener("animationend", () => $("send-code").classList.remove("shake"));

// --- Réception ---------------------------------------------------------------

const receiveRoot = $("receive-code");
const receiveMessage = $("receive-message");
const receiveResult = $("receive-result");
const downloadList = $("download-list");
let stopReceiveCountdown = null;
let receivedFiles = [];
let receivedCodeValue = "";
const copyButton = $("copy-text");
const COPY_LABEL = copyButton.textContent;
let copyTimer = 0;

const receiveCode = createCodeEntry(receiveRoot, {
    onChange: () => { receiveMessage.textContent = ""; },
    onComplete: lookup,
});

receiveRoot.addEventListener("animationend", () => receiveRoot.classList.remove("shake"));

async function lookup(code) {
    receiveCode.lock(true);
    receiveRoot.classList.add("loading");
    try {
        const response = await fetch(`${API}/${code}`, { cache: "no-store" });
        if (!response.ok) throw new Error(await readError(response));
        const data = await response.json();
        if (!data.files.length) throw new Error("L'envoi est encore en cours, réessayez dans un instant.");
        await showReceived(data);
    } catch (error) {
        receiveMessage.textContent = error.message === "Failed to fetch" ? "Serveur injoignable." : error.message;
        receiveCode.shake();
        receiveCode.lock(false);
        setTimeout(() => { receiveCode.clear(); receiveCode.focus(); }, 450);
    } finally {
        receiveRoot.classList.remove("loading");
    }
}

function downloadUrl(code, id) {
    return `${API}/${code}/${encodeURIComponent(id)}`;
}

/** Contenu du texte partagé, ou null s'il n'y en a pas (ou s'il est illisible). */
async function fetchText(code, file) {
    if (!file) return null;
    try {
        const response = await fetch(downloadUrl(code, file.id), { cache: "no-store" });
        return response.ok ? await response.text() : null;
    } catch {
        return null;
    }
}

async function showReceived(data) {
    const textEntry = data.files.find((file) => file.name === TEXT_NAME && file.size <= MAX_TEXT_BYTES);
    const text = await fetchText(data.code, textEntry);
    // Texte illisible : il reste proposé au téléchargement comme un fichier.
    receivedFiles = text === null ? data.files : data.files.filter((file) => file !== textEntry);
    $("received-text-content").textContent = text ?? "";
    $("received-text").hidden = text === null;
    copyButton.textContent = COPY_LABEL;
    receivedCodeValue = data.code;
    receiveRoot.classList.add("success");
    downloadList.replaceChildren(...receivedFiles.map((file) => {
        const item = document.createElement("li");
        item.className = "file-item";
        const link = document.createElement("a");
        link.className = "file-download";
        link.href = downloadUrl(data.code, file.id);
        link.setAttribute("download", file.name);
        link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v12M7 11l5 5 5-5M5 20h14"></path></svg>';
        const name = document.createElement("span");
        name.className = "file-name";
        name.textContent = file.name;
        const size = document.createElement("span");
        size.className = "file-size";
        size.textContent = formatSize(file.size);
        link.append(name, size);
        item.append(link);
        return item;
    }));
    $("download-all").hidden = receivedFiles.length < 2;
    receiveResult.hidden = false;
    stopReceiveCountdown?.();
    stopReceiveCountdown = startCountdown($("receive-countdown"), data.expires, data.now, () => {
        resetReceive();
        receiveMessage.textContent = "Ce code a expiré.";
    });
}

function resetReceive() {
    stopReceiveCountdown?.();
    receiveResult.hidden = true;
    receiveRoot.classList.remove("success");
    receiveCode.lock(false);
    receiveCode.clear();
    receiveMessage.textContent = "";
}

copyButton.addEventListener("click", async () => {
    const content = $("received-text-content");
    try {
        await navigator.clipboard.writeText(content.textContent);
        copyButton.textContent = "Copié";
    } catch {
        getSelection().selectAllChildren(content); // presse-papiers refusé : tout est sélectionné
        copyButton.textContent = "Texte sélectionné, copiez-le";
    }
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copyButton.textContent = COPY_LABEL; }, 1800);
});

$("download-all").addEventListener("click", async () => {
    // Un téléchargement à la fois, espacés, pour ne pas être bloqué par le navigateur.
    for (const file of receivedFiles) {
        const link = document.createElement("a");
        link.href = downloadUrl(receivedCodeValue, file.id);
        link.download = file.name;
        document.body.append(link);
        link.click();
        link.remove();
        await new Promise((resolve) => setTimeout(resolve, 700));
    }
});

$("other-code").addEventListener("click", () => {
    resetReceive();
    receiveCode.focus();
});

// --- Démarrage ---------------------------------------------------------------

showSendStep("compose");
updateSendState();

// Service réservé aux IP françaises : on prévient tout de suite plutôt qu'à l'envoi.
fetch(`${API}/access`, { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : { allowed: true }))
    .then(({ allowed }) => {
        if (allowed) return;
        const notice = document.createElement("p");
        notice.className = "transfer-blocked";
        notice.setAttribute("role", "alert");
        notice.textContent = "Pathfile n'est accessible que depuis la France.";
        document.querySelector(".transfer-switch").before(notice);
        document.querySelectorAll(".transfer-switch, .transfer-card").forEach((el) => el.setAttribute("inert", ""));
        document.querySelector(".transfer-layout").classList.add("is-blocked");
    })
    .catch(() => {});
if (location.hash === "#recevoir") setMode("receive", { focus: true });
