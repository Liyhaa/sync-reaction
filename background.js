const DASHBOARD_URL = chrome.runtime.getURL("dashboard.html");
const ADD_TO_WORKSPACE = "add-to-workspace";
let openingTabId;
let workspaceRequests = Promise.resolve();

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: ADD_TO_WORKSPACE,
    title: "添加到同幕",
    contexts: ["page", "link", "video"],
    documentUrlPatterns: ["http://*/*", "https://*/*"]
  });
});

async function openWorkspace(windowId, address) {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["TAB"],
    documentUrls: [DASHBOARD_URL]
  });
  const existing = contexts.find(context => context.windowId === windowId) || contexts[0];
  let tabId = existing?.tabId;
  let workspaceWindowId = existing?.windowId;

  if (tabId === undefined && openingTabId !== undefined) {
    const opening = await chrome.tabs.get(openingTabId).catch(() => null);
    if (opening && (opening.pendingUrl === DASHBOARD_URL || opening.url === DASHBOARD_URL)) {
      tabId = opening.id;
      workspaceWindowId = opening.windowId;
    }
  }
  if (tabId === undefined) {
    const opened = await chrome.tabs.create({ url: DASHBOARD_URL, windowId });
    tabId = openingTabId = opened.id;
    workspaceWindowId = opened.windowId;
  }

  if (address) {
    const key = `tongmu.add.${tabId}.${Date.now()}.${crypto.randomUUID()}`;
    await chrome.storage.session.set({ [key]: address });
  }
  await chrome.tabs.update(tabId, { active: true });
  if (workspaceWindowId !== windowId) {
    await chrome.windows.update(workspaceWindowId, { focused: true });
  }
}

function queueWorkspace(windowId, address) {
  workspaceRequests = workspaceRequests
    .then(() => openWorkspace(windowId, address))
    .catch(error => console.error("Unable to open workspace", error));
}

chrome.action.onClicked.addListener(tab => queueWorkspace(tab.windowId));
function addFromContextMenu(info, tab) {
  if (info.menuItemId !== ADD_TO_WORKSPACE) return;
  const address = info.linkUrl || info.frameUrl || info.pageUrl;
  if (/^https?:\/\//i.test(address || "")) queueWorkspace(tab?.windowId, address);
}

chrome.contextMenus.onClicked.addListener(addFromContextMenu);

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.url !== DASHBOARD_URL) return;
  if (message?.type === "youtube-embed") {
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [2],
      addRules: [{
        id: 2,
        condition: {
          initiatorDomains: [chrome.runtime.id],
          requestDomains: ["www.youtube.com"],
          urlFilter: "|https://www.youtube.com/embed/",
          resourceTypes: ["sub_frame"]
        },
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "referer", operation: "set", value: `https://${chrome.runtime.id}/` }]
        }
      }]
    }).then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  if (message?.type !== "audio-access") return;
  chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1],
    addRules: [{
      id: 1,
      condition: {
        initiatorDomains: [chrome.runtime.id],
        requestDomains: ["bilivideo.com", "bilivideo.cn"],
        resourceTypes: ["xmlhttprequest"]
      },
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "referer", operation: "set", value: "https://www.bilibili.com/" }]
      }
    }]
  }).then(() => reply({ ok: true }), () => reply({ ok: false }));
  return true;
});
