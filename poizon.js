import { DurableObject } from "cloudflare:workers";

// 每个房间最多保留的消息条数
const MAX_ROOM_MESSAGES = 500;

const MAX_USERS = 10;
const DEFAULT_AUTH_CODE = "1122";
const ONLINE_WINDOW = 60000;
const RECALL_WINDOW = 10 * 60 * 1000;
const MANAGER_QQ = "10001";
const TYPING_WINDOW = 4000;
const CALL_RING_TIMEOUT = 30000;
const CALL_RECORD_TTL = 30000;

const BRAND_ICON = "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcRIwhDao0gbOcruxg2_8It_dZzfsd4JNWOgW3tPtTi5aQ&s=10";
const DEFAULT_AVATAR = "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQGPop4Q3syitUXih2JvWF2PcV0L2VGs6PugHGcxoCrxQ&s=10";

function nowTime() {
  const d = new Date();
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

function makeDmRoomId(a, b) {
  return "dm__" + [a, b].sort().join("__");
}

function parseDmRoomId(roomId, uid) {
  if (!roomId || !roomId.startsWith("dm__")) return null;
  const rest = roomId.slice(4);
  const parts = rest.split("__");
  if (parts.length < 2) return null;
  if (parts[0] === uid) return parts[1];
  if (parts[1] === uid) return parts[0];
  return parts[1];
}

function ensureProfile(u) {
  if (!u.profile || typeof u.profile !== "object") {
    u.profile = { bio: "", gender: "", zodiac: "", occupation: "", location: "" };
  }
  if (!u.reads || typeof u.reads !== "object") u.reads = {};
  if (!Array.isArray(u.friends)) u.friends = [];
  if (!Array.isArray(u.groups)) u.groups = [];
  if (typeof u.isAdmin !== "boolean") u.isAdmin = String(u.qq) === MANAGER_QQ;
}

export class ChatServer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.meta = null;
    this.users = null;
    this.groups = null;
    this.friendRequests = null;
    this.messages = null;
    this.authCodes = null;
    this.settings = null;
    this.typing = {};
    this.calls = {};
    this._usersSavedAt = 0;

    ctx.blockConcurrencyWhile(async () => {
      await this.loadAll();
    });
  }

  async loadAll() {
    let dirty = false;
    let meta = await this.ctx.storage.get("meta");
    let users = await this.ctx.storage.get("users");
    let groups = await this.ctx.storage.get("groups");
    let friendRequests = await this.ctx.storage.get("friendRequests");
    let authCodes = await this.ctx.storage.get("authCodes");
    let settings = await this.ctx.storage.get("settings");

    // 消息改为按房间分键存储：msg:<roomId>
    // 避免所有房间挤在一个 value 里（单 value 上限 128KB，且每发一条消息要重写全部房间）
    let messages = {};
    const roomEntries = await this.ctx.storage.list({ prefix: "msg:" });
    for (const [k, v] of roomEntries) {
      messages[k.slice(4)] = Array.isArray(v) ? v.slice(-MAX_ROOM_MESSAGES) : [];
    }
    const legacyMessages = await this.ctx.storage.get("messages");
    if (legacyMessages && typeof legacyMessages === "object") {
      for (const [rid, arr] of Object.entries(legacyMessages)) {
        if (!Array.isArray(arr)) continue;
        const trimmed = arr.slice(-MAX_ROOM_MESSAGES);
        if (!messages[rid] || messages[rid].length < trimmed.length) messages[rid] = trimmed;
      }
      dirty = true;
    }

    if (!meta) meta = { nextQQ: 10001, seq: 100, version: 7 };
    if (!users || typeof users !== "object") users = {};
    if (!groups || typeof groups !== "object") groups = {};
    if (!friendRequests || typeof friendRequests !== "object") friendRequests = {};
    if (!messages || typeof messages !== "object") messages = {};
    if (!authCodes || typeof authCodes !== "object") authCodes = {};
    if (!settings || typeof settings !== "object") settings = { maxUsers: MAX_USERS };

    let maxQQ = 10000;
    for (const u of Object.values(users)) {
      if (!Array.isArray(u.friends)) u.friends = [];
      if (!Array.isArray(u.groups)) u.groups = [];
      if (typeof u.joinedSeq !== "number") u.joinedSeq = 0;
      ensureProfile(u);
      if (String(u.qq) === MANAGER_QQ) u.isAdmin = true;
      const q = Number(u.qq);
      if (!Number.isNaN(q) && q > maxQQ) maxQQ = q;
    }
    if (!meta.nextQQ || meta.nextQQ <= maxQQ) meta.nextQQ = maxQQ + 1;
    if (!meta.seq) meta.seq = 100;

    for (const [reqId, req] of Object.entries(friendRequests)) {
      if (!req || !users[req.from] || !users[req.to]) delete friendRequests[reqId];
    }

    for (const g of Object.values(groups)) {
      if (!g.joinedSeqMap || typeof g.joinedSeqMap !== "object") g.joinedSeqMap = {};
    }

    if (!messages.lobby) messages.lobby = [];

    if (!authCodes[DEFAULT_AUTH_CODE]) {
      authCodes[DEFAULT_AUTH_CODE] = {
        code: DEFAULT_AUTH_CODE,
        maxUses: 0,
        used: 0,
        expiresAt: 0,
        createdBy: "system",
        createdAt: Date.now(),
        active: true,
        note: "默认企业验证码"
      };
    }
    for (const c of Object.values(authCodes)) {
      if (typeof c.used !== "number") c.used = 0;
      if (typeof c.active !== "boolean") c.active = true;
    }

    this.meta = meta;
    this.users = users;
    this.groups = groups;
    this.friendRequests = friendRequests;
    this.messages = messages;
    this.authCodes = authCodes;
    this.settings = settings;

    // 只在首次初始化 / 旧格式迁移时落盘，避免每次唤醒都全量重写
    if (dirty) {
      const batch = {};
      for (const [rid, arr] of Object.entries(this.messages)) batch["msg:" + rid] = arr;
      batch.meta = this.meta;
      batch.users = this.users;
      batch.groups = this.groups;
      batch.friendRequests = this.friendRequests;
      batch.authCodes = this.authCodes;
      batch.settings = this.settings;
      await this.ctx.storage.put(batch);
      await this.ctx.storage.delete("messages");
    }
  }

  async saveAll() {
    const batch = {
      meta: this.meta,
      users: this.users,
      groups: this.groups,
      friendRequests: this.friendRequests,
      authCodes: this.authCodes,
      settings: this.settings
    };
    for (const [rid, arr] of Object.entries(this.messages)) batch["msg:" + rid] = arr;
    await this.ctx.storage.put(batch);
  }

  async saveUsers() { await this.ctx.storage.put("users", this.users); }
  async saveGroups() { await this.ctx.storage.put("groups", this.groups); }
  async saveRequests() { await this.ctx.storage.put("friendRequests", this.friendRequests); }
  // 只写变化的房间，写入量从「全部房间」降到「单个房间」
  async saveMessages(roomId) {
    if (roomId) {
      await this.ctx.storage.put("msg:" + roomId, this.messages[roomId] || []);
      return;
    }
    const batch = {};
    for (const [rid, arr] of Object.entries(this.messages)) batch["msg:" + rid] = arr;
    if (Object.keys(batch).length) await this.ctx.storage.put(batch);
  }

  // 轮询时限制 users 落盘频率，避免每个客户端每几秒全量重写用户表
  async saveUsersThrottled(minMs = 8000) {
    const now = Date.now();
    if (this._usersSavedAt && now - this._usersSavedAt < minMs) return;
    this._usersSavedAt = now;
    await this.saveUsers();
  }
  async saveMeta() { await this.ctx.storage.put("meta", this.meta); }

  maxUsers() {
    return (this.settings && Number(this.settings.maxUsers)) || MAX_USERS;
  }

  getUserList() {
    const now = Date.now();
    return Object.values(this.users)
      .map(u => ({
        id: u.id,
        qq: u.qq,
        nickname: u.nickname,
        avatarUrl: u.avatarUrl || DEFAULT_AVATAR,
        online: now - u.lastSeen < ONLINE_WINDOW,
        isAdmin: !!u.isAdmin,
        profile: u.profile || { bio: "", gender: "", zodiac: "", occupation: "", location: "" }
      }))
      .sort((a, b) => Number(a.qq) - Number(b.qq));
  }

  getLastPreview(roomId) {
    const arr = this.messages[roomId] || [];
    if (!arr.length) return null;
    const m = arr[arr.length - 1];
    let content;
    if (m.recalled) content = "[已撤回]";
    else if (m.type === "image") content = "[图片]";
    else if (m.type === "voice") content = "[语音]";
    else if (m.type === "file") content = "[文件] " + ((m.fileInfo && m.fileInfo.name) || "");
    else content = m.content;
    return {
      senderName: m.senderName,
      content,
      time: m.time,
      ts: m.ts
    };
  }

  getRoomMeta(roomId, uid) {
    if (roomId === "lobby") {
      const online = this.getUserList().filter(u => u.online).length;
      return {
        id: "lobby",
        name: "企业全员群",
        type: "group",
        subtitle: online + " 人在线 · 共 " + Object.keys(this.users).length + "/" + this.maxUsers() + " 人",
        avatarUrl: BRAND_ICON
      };
    }

    const dmOtherId = parseDmRoomId(roomId, uid);
    if (dmOtherId) {
      const other = this.users[dmOtherId];
      if (!other) return null;
      const online = Date.now() - other.lastSeen < ONLINE_WINDOW;
      return {
        id: roomId,
        name: other.nickname,
        type: "private",
        subtitle: (online ? "在线" : "离线") + " · QQ " + other.qq,
        avatarUrl: other.avatarUrl || DEFAULT_AVATAR,
        targetUserId: other.id,
        online
      };
    }

    if (roomId.startsWith("group__")) {
      const gid = roomId.slice(7);
      const g = this.groups[gid];
      if (!g) return null;
      return {
        id: roomId,
        name: g.name,
        type: "group",
        subtitle: g.members.length + " 人群聊",
        avatarUrl: g.avatarUrl || BRAND_ICON
      };
    }

    return null;
  }

  computeUnreadFor(me, roomId, uid) {
    const arr = this.messages[roomId] || [];
    if (!arr.length) return { count: 0, firstId: null };
    let floor = 0;
    if (roomId === "lobby") floor = me.joinedSeq || 0;
    else if (roomId.startsWith("group__")) {
      const gid = roomId.slice(7);
      const g = this.groups[gid];
      if (g && g.joinedSeqMap) floor = g.joinedSeqMap[uid] || 0;
    }
    const effectiveRead = Math.max(me.reads[roomId] || 0, floor);
    let count = 0;
    let firstId = null;
    // 消息按 id 升序，从尾部倒着数：未读为 0 时 O(1)
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].id > effectiveRead) {
        firstId = arr[i].id;
        count++;
      } else {
        break;
      }
    }
    return { count, firstId };
  }

  buildState(uid, roomId) {
    const me = this.users[uid];
    if (!me) return null;
    me.lastSeen = Date.now();
    ensureProfile(me);

    const users = this.getUserList();
    const targetRoom = this.getRoomMeta(roomId || "lobby", uid) ? (roomId || "lobby") : "lobby";
    const currentRoom = this.getRoomMeta(targetRoom, uid);

    // 读取前先计算当前房间未读（用于“一键跳转首条未读”）
    const curUnread = this.computeUnreadFor(me, targetRoom, uid);

    let rawMessages = this.messages[targetRoom] || [];

    if (rawMessages.length > 0) {
      const maxId = rawMessages[rawMessages.length - 1].id;
      if (!me.reads[targetRoom] || me.reads[targetRoom] < maxId) {
        me.reads[targetRoom] = maxId;
      }
    } else if (!me.reads[targetRoom]) {
      me.reads[targetRoom] = 0;
    }

    let roomMembers = [];
    if (targetRoom === "lobby") {
      roomMembers = users.map(u => ({
        ...u,
        isFriend: u.id === uid || me.friends.includes(u.id)
      }));
    } else if (targetRoom.startsWith("group__")) {
      const gid = targetRoom.slice(7);
      const g = this.groups[gid];
      if (g) {
        const set = new Set(g.members);
        roomMembers = users.filter(u => set.has(u.id)).map(u => ({
          ...u,
          isFriend: u.id === uid || me.friends.includes(u.id)
        }));
      }
    } else {
      const dmOtherId = parseDmRoomId(targetRoom, uid);
      if (dmOtherId) {
        roomMembers = users.filter(u => u.id === dmOtherId || u.id === uid).map(u => ({
          ...u,
          isFriend: u.id === uid || me.friends.includes(u.id)
        }));
      }
    }

    const roomReads = {};
    for (const u of roomMembers) {
      const targetUser = this.users[u.id];
      roomReads[u.id] = (targetUser && targetUser.reads && targetUser.reads[targetRoom]) || 0;
    }

    let visibleMessages = rawMessages;
    if (targetRoom === "lobby") {
      const floor = typeof me.joinedSeq === "number" ? me.joinedSeq : 0;
      visibleMessages = rawMessages.filter(m => m.id > floor);
    } else if (targetRoom.startsWith("group__")) {
      const gid = targetRoom.slice(7);
      const g = this.groups[gid];
      if (g && g.joinedSeqMap && typeof g.joinedSeqMap[uid] === "number") {
        const floor = g.joinedSeqMap[uid];
        visibleMessages = rawMessages.filter(m => m.id > floor);
      }
    }

    const incomingRequests = [];
    const sentRequestTargets = [];
    for (const [reqId, req] of Object.entries(this.friendRequests)) {
      if (req.to === uid) {
        const fromUser = this.users[req.from];
        if (fromUser) {
          incomingRequests.push({
            requestId: reqId,
            fromId: fromUser.id,
            fromNickname: fromUser.nickname,
            fromQQ: fromUser.qq,
            fromAvatar: fromUser.avatarUrl || DEFAULT_AVATAR,
            message: req.message || "",
            time: req.time
          });
        }
      }
      if (req.from === uid) sentRequestTargets.push(req.to);
    }

    const friendSet = new Set(me.friends);
    const sentSet = new Set(sentRequestTargets);
    const enrichedUsers = users.map(u => ({
      ...u,
      isFriend: u.id === uid || friendSet.has(u.id),
      requestSent: sentSet.has(u.id)
    }));

    const conversations = [{
      id: "lobby",
      name: "企业全员群",
      type: "group",
      subtitle: users.filter(u => u.online).length + " 人在线",
      avatarUrl: BRAND_ICON,
      lastMessage: this.getLastPreview("lobby")
    }];

    for (const fid of me.friends) {
      const f = this.users[fid];
      if (!f) continue;
      const dmId = makeDmRoomId(me.id, fid);
      const online = Date.now() - f.lastSeen < ONLINE_WINDOW;
      conversations.push({
        id: dmId,
        name: f.nickname,
        type: "private",
        subtitle: (online ? "在线" : "离线") + " · QQ " + f.qq,
        avatarUrl: f.avatarUrl || DEFAULT_AVATAR,
        online,
        targetUserId: f.id,
        lastMessage: this.getLastPreview(dmId)
      });
    }

    for (const gid of me.groups) {
      const g = this.groups[gid];
      if (!g) continue;
      conversations.push({
        id: "group__" + gid,
        name: g.name,
        type: "group",
        subtitle: g.members.length + " 人群聊",
        avatarUrl: g.avatarUrl || BRAND_ICON,
        lastMessage: this.getLastPreview("group__" + gid)
      });
    }

    // 其他会话未读数（当前会话已在读取时清零）
    const unreadMap = {};
    for (const c of conversations) {
      if (c.id === targetRoom) continue;
      const r = this.computeUnreadFor(me, c.id, uid);
      if (r.count > 0) unreadMap[c.id] = r.count;
    }

    // 输入中
    const typingMap = this.typing[targetRoom] || {};
    const typingUsers = [];
    const now = Date.now();
    for (const [tuid, ts] of Object.entries(typingMap)) {
      if (tuid === uid) continue;
      if (now - ts < TYPING_WINDOW) {
        const u = this.users[tuid];
        if (u) typingUsers.push({ id: tuid, nickname: u.nickname });
      } else {
        delete typingMap[tuid];
      }
    }

    // 通话状态
    const callInfo = this.getActiveCallForUser(uid);

    return {
      serverNow: now,
      me: {
        id: me.id,
        qq: me.qq,
        nickname: me.nickname,
        avatarUrl: me.avatarUrl || DEFAULT_AVATAR,
        profile: me.profile,
        friends: me.friends,
        groups: me.groups,
        isAdmin: !!me.isAdmin
      },
      users: enrichedUsers,
      roomMembers,
      roomReads,
      conversations,
      currentRoom,
      messages: visibleMessages.slice(-200),
      friendRequests: incomingRequests,
      currentRoomUnread: curUnread.count,
      currentRoomFirstUnreadId: curUnread.firstId,
      unread: unreadMap,
      typingUsers,
      call: callInfo
    };
  }

  getActiveCallForUser(uid) {
    const now = Date.now();
    let result = null;
    for (const [cid, c] of Object.entries(this.calls)) {
      if (c.status === "ended") {
        if (now - c.endedAt > CALL_RECORD_TTL) delete this.calls[cid];
        continue;
      }
      if (c.status === "ringing" && now - c.createdAt > CALL_RING_TIMEOUT) {
        c.status = "ended";
        c.endedAt = now;
        const otherId = c.fromId === uid ? c.toId : c.fromId;
        if (c.fromId !== uid && c.toId !== uid) {
          // 用户不在本次通话中
        }
        if (c.signalsFor[otherId]) {
          c.signalsFor[otherId].push({ from: "system", data: { type: "timeout" } });
        }
        continue;
      }
      if (c.fromId === uid || c.toId === uid) {
        const signals = c.signalsFor[uid] || [];
        c.signalsFor[uid] = [];
        result = {
          id: c.id,
          fromId: c.fromId,
          toId: c.toId,
          fromName: c.fromName,
          fromAvatar: c.fromAvatar,
          toName: c.toName,
          toAvatar: c.toAvatar,
          type: c.type,
          status: c.status,
          createdAt: c.createdAt,
          answeredAt: c.answeredAt,
          isCaller: c.fromId === uid,
          signals
        };
        break;
      }
    }
    return result;
  }

  async fetch(request) {
    const url = new URL(request.url);

    // ---------- 登录/注册 ----------
    if (url.pathname === "/api/auth" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const nickname = String(body.nickname || "").trim().slice(0, 16);
      const code = String(body.code || "").trim();

      if (!nickname) return json({ error: "请输入昵称" }, 400);
      if (!code) return json({ error: "请输入验证码" }, 400);

      const codeInfo = this.authCodes[code];
      if (!codeInfo || !codeInfo.active) return json({ error: "验证码无效" }, 401);
      if (codeInfo.expiresAt && Date.now() > codeInfo.expiresAt) return json({ error: "验证码已过期" }, 401);
      if (codeInfo.maxUses > 0 && codeInfo.used >= codeInfo.maxUses) return json({ error: "验证码已用完" }, 401);

      let found = Object.values(this.users).find(u => u.nickname === nickname);
      if (!found) {
        if (Object.keys(this.users).length >= this.maxUsers()) {
          return json({ error: "账户已满（最多 " + this.maxUsers() + " 人），请用已有昵称登录" }, 400);
        }
        const uid = "u_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
        const qq = String(this.meta.nextQQ++);
        const joinMsgId = ++this.meta.seq;

        found = {
          id: uid,
          qq,
          nickname,
          avatarUrl: DEFAULT_AVATAR,
          profile: { bio: "", gender: "", zodiac: "", occupation: "", location: "" },
          friends: [],
          groups: [],
          reads: {},
          joinedSeq: joinMsgId - 1,
          lastSeen: Date.now(),
          isAdmin: qq === MANAGER_QQ
        };
        this.users[uid] = found;

        const lobby = this.messages.lobby || [];
        lobby.push({
          id: joinMsgId,
          roomId: "lobby",
          senderId: "system",
          senderName: "系统消息",
          senderQQ: "10000",
          avatarUrl: BRAND_ICON,
          time: nowTime(),
          ts: Date.now(),
          type: "text",
          content: nickname + "（QQ " + qq + "）已加入企业全员群"
        });
        this.messages.lobby = lobby;
        if (codeInfo.maxUses > 0) codeInfo.used++;
        await this.saveAll();
      } else {
        found.lastSeen = Date.now();
        ensureProfile(found);
        await this.saveUsers();
      }

      const state = this.buildState(found.id, "lobby");
      return json({ ok: true, user: state.me, state });
    }

    // ---------- 状态轮询 ----------
    if (url.pathname === "/api/state" && request.method === "GET") {
      const uid = url.searchParams.get("uid") || "";
      const roomId = url.searchParams.get("roomId") || "lobby";
      const me = this.users[uid];
      if (!me) return json({ error: "请重新登录" }, 401);
      const state = this.buildState(uid, roomId);
      await this.saveUsersThrottled();
      return json(state);
    }

    // ---------- 正在输入 ----------
    if (url.pathname === "/api/typing" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const roomId = body.roomId || "lobby";
      if (!this.users[uid]) return json({ error: "用户不存在" }, 404);
      let targetRoom = roomId;
      const dm = parseDmRoomId(roomId, uid);
      if (dm) targetRoom = makeDmRoomId(uid, dm);
      if (!this.typing[targetRoom]) this.typing[targetRoom] = {};
      this.typing[targetRoom][uid] = Date.now();
      return json({ ok: true });
    }

    // ---------- 个人资料 ----------
    if (url.pathname === "/api/profile" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const me = this.users[uid];
      if (!me) return json({ error: "用户不存在" }, 404);
      ensureProfile(me);

      if (body.nickname) {
        const nickname = String(body.nickname).trim().slice(0, 16);
        if (nickname) {
          const exist = Object.values(this.users).find(u => u.nickname === nickname && u.id !== uid);
          if (exist) return json({ error: "昵称已被使用" }, 400);
          me.nickname = nickname;
        }
      }
      if (body.avatarUrl) me.avatarUrl = body.avatarUrl;
      if (body.profile && typeof body.profile === "object") {
        me.profile.bio = String(body.profile.bio || "").slice(0, 200);
        me.profile.gender = String(body.profile.gender || "").slice(0, 10);
        me.profile.zodiac = String(body.profile.zodiac || "").slice(0, 10);
        me.profile.occupation = String(body.profile.occupation || "").slice(0, 30);
        me.profile.location = String(body.profile.location || "").slice(0, 30);
      }

      await this.saveUsers();
      return json({
        ok: true,
        user: {
          id: me.id,
          qq: me.qq,
          nickname: me.nickname,
          avatarUrl: me.avatarUrl,
          profile: me.profile,
          isAdmin: !!me.isAdmin
        }
      });
    }

    // ---------- 好友申请 ----------
    if (url.pathname === "/api/friend/request" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const targetId = body.targetId;
      const message = String(body.message || "").trim().slice(0, 50);

      const me = this.users[uid];
      const target = this.users[targetId];
      if (!me || !target) return json({ error: "用户不存在" }, 404);
      if (uid === targetId) return json({ error: "不能添加自己" }, 400);
      if (me.friends.includes(targetId)) return json({ error: "已经是好友" }, 400);

      const reverseEntry = Object.entries(this.friendRequests).find(([id, r]) => r.from === targetId && r.to === uid);
      if (reverseEntry) {
        const [reverseId] = reverseEntry;
        if (!me.friends.includes(targetId)) me.friends.push(targetId);
        if (!target.friends.includes(uid)) target.friends.push(uid);
        delete this.friendRequests[reverseId];
        const dmId = makeDmRoomId(uid, targetId);
        if (!this.messages[dmId]) {
          const msgId = ++this.meta.seq;
          this.messages[dmId] = [{
            id: msgId,
            roomId: dmId,
            senderId: "system",
            senderName: "系统消息",
            senderQQ: "10000",
            avatarUrl: BRAND_ICON,
            time: nowTime(),
            ts: Date.now(),
            type: "text",
            content: "你们已互相通过好友申请，开始聊天吧"
          }];
        }
        await this.saveAll();
        return json({ ok: true, autoAccepted: true, message: "对方已向你申请，已自动成为好友" });
      }

      const exist = Object.values(this.friendRequests).find(r => r.from === uid && r.to === targetId);
      if (exist) return json({ error: "已发送过申请，等待对方同意" }, 400);

      const reqId = "req_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5);
      this.friendRequests[reqId] = { from: uid, to: targetId, message, time: Date.now() };
      await this.saveRequests();
      return json({ ok: true, message: "好友申请已发送" });
    }

    // ---------- 处理好友申请 ----------
    if (url.pathname === "/api/friend/handle" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const reqId = body.requestId;
      const action = body.action;
      const req = this.friendRequests[reqId];
      if (!req) return json({ error: "申请不存在" }, 404);

      if (action === "accept") {
        const a = this.users[req.from];
        const b = this.users[req.to];
        if (a && b) {
          if (!a.friends.includes(b.id)) a.friends.push(b.id);
          if (!b.friends.includes(a.id)) b.friends.push(a.id);
          const dmId = makeDmRoomId(a.id, b.id);
          if (!this.messages[dmId]) {
            const msgId = ++this.meta.seq;
            this.messages[dmId] = [{
              id: msgId,
              roomId: dmId,
              senderId: "system",
              senderName: "系统消息",
              senderQQ: "10000",
              avatarUrl: BRAND_ICON,
              time: nowTime(),
              ts: Date.now(),
              type: "text",
              content: "你们已成为好友，开始聊天吧"
            }];
          }
        }
      }
      delete this.friendRequests[reqId];
      await this.saveAll();
      return json({ ok: true });
    }

    // ---------- 删除好友 ----------
    if (url.pathname === "/api/friend/delete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const targetId = body.targetId;
      const me = this.users[uid];
      const target = this.users[targetId];
      if (!me || !target) return json({ error: "用户不存在" }, 404);

      me.friends = me.friends.filter(id => id !== targetId);
      target.friends = target.friends.filter(id => id !== uid);
      await this.saveUsers();
      return json({ ok: true });
    }

    // ---------- 创建群聊 ----------
    if (url.pathname === "/api/group/create" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const name = String(body.name || "").trim().slice(0, 30);
      const memberIds = Array.isArray(body.memberIds) ? body.memberIds : [];
      const me = this.users[uid];
      if (!me) return json({ error: "用户不存在" }, 404);
      if (!name) return json({ error: "请输入群名称" }, 400);

      const gid = "g_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5);
      const members = Array.from(new Set([uid, ...memberIds.filter(id => this.users[id])]));

      const createMsgId = ++this.meta.seq;
      const joinedSeqMap = {};
      for (const mid of members) joinedSeqMap[mid] = createMsgId - 1;

      const group = {
        id: gid,
        name,
        ownerId: uid,
        members,
        joinedSeqMap,
        avatarUrl: BRAND_ICON,
        createdAt: Date.now()
      };
      this.groups[gid] = group;

      for (const mid of members) {
        if (!this.users[mid].groups.includes(gid)) this.users[mid].groups.push(gid);
      }

      const roomId = "group__" + gid;
      this.messages[roomId] = [{
        id: createMsgId,
        roomId,
        senderId: "system",
        senderName: "系统消息",
        senderQQ: "10000",
        avatarUrl: BRAND_ICON,
        time: nowTime(),
        ts: Date.now(),
        type: "text",
        content: "群聊「" + name + "」已创建，共 " + members.length + " 人"
      }];

      await this.saveAll();
      return json({ ok: true, group: { id: gid, name, memberCount: members.length }, roomId });
    }

    // ---------- 发送消息（支持引用/语音/文件） ----------
    if (url.pathname === "/api/send" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const roomId = body.roomId || "lobby";
      const type = ["text", "image", "voice", "file"].includes(body.type) ? body.type : "text";
      const content = String(body.content || "").trim();
      const reply = body.reply || null;

      const me = this.users[uid];
      if (!me) return json({ error: "请先登录" }, 401);
      if (!content) return json({ error: "消息不能为空" }, 400);
      me.lastSeen = Date.now();
      ensureProfile(me);

      let targetRoom = "lobby";
      const dmOtherId = parseDmRoomId(roomId, uid);
      if (dmOtherId) {
        if (!me.friends.includes(dmOtherId)) return json({ error: "请先添加对方为好友再私聊" }, 403);
        targetRoom = makeDmRoomId(uid, dmOtherId);
      } else if (roomId.startsWith("group__")) {
        const gid = roomId.slice(7);
        const g = this.groups[gid];
        if (!g || !g.members.includes(uid)) return json({ error: "不在群聊中" }, 403);
        targetRoom = roomId;
      }

      if (!this.messages[targetRoom]) this.messages[targetRoom] = [];

      const msg = {
        id: ++this.meta.seq,
        roomId: targetRoom,
        senderId: me.id,
        senderName: me.nickname,
        senderQQ: me.qq,
        avatarUrl: me.avatarUrl || DEFAULT_AVATAR,
        time: nowTime(),
        ts: Date.now(),
        type,
        content,
        reply: reply ? {
          id: reply.id,
          senderName: String(reply.senderName || "").slice(0, 20),
          content: String(reply.content || "").slice(0, 100),
          type: reply.type === "image" ? "image" : (reply.type === "voice" ? "voice" : (reply.type === "file" ? "file" : "text"))
        } : null,
        recalled: false
      };
      if (type === "voice" && body.voiceInfo) {
        msg.voiceInfo = { duration: Math.max(1, Number(body.voiceInfo.duration) || 1) };
      }
      if (type === "file" && body.fileInfo) {
        msg.fileInfo = {
          name: String(body.fileInfo.name || "文件").slice(0, 80),
          size: Number(body.fileInfo.size) || 0,
          type: String(body.fileInfo.type || "")
        };
      }

      this.messages[targetRoom].push(msg);
      if (this.messages[targetRoom].length > 500) {
        this.messages[targetRoom] = this.messages[targetRoom].slice(-500);
      }
      me.reads[targetRoom] = msg.id;

      // 清除该房间其他人的输入中状态
      if (this.typing[targetRoom]) {
        this.typing[targetRoom][uid] = 0;
      }

      await this.ctx.storage.put({
        users: this.users,
        ["msg:" + targetRoom]: this.messages[targetRoom]
      });
      return json({ ok: true, message: msg, state: this.buildState(uid, targetRoom) });
    }

    // ---------- 撤回消息 ----------
    if (url.pathname === "/api/message/recall" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const roomId = body.roomId || "lobby";
      const msgId = Number(body.msgId);

      const me = this.users[uid];
      if (!me) return json({ error: "请先登录" }, 401);
      if (!roomId || !msgId) return json({ error: "参数错误" }, 400);

      let targetRoom = roomId;
      const dmOtherId = parseDmRoomId(roomId, uid);
      if (dmOtherId) targetRoom = makeDmRoomId(uid, dmOtherId);

      const arr = this.messages[targetRoom] || [];
      const msg = arr.find(m => m.id === msgId);
      if (!msg) return json({ error: "消息不存在" }, 404);
      if (msg.senderId !== uid) return json({ error: "只能撤回自己的消息" }, 403);
      if (msg.recalled) return json({ error: "消息已撤回" }, 400);
      if (Date.now() - msg.ts > RECALL_WINDOW) {
        return json({ error: "超过可撤回时间（10 分钟）" }, 400);
      }

      msg.recalled = true;
      msg.recalledAt = Date.now();
      msg.content = "";
      msg.type = "recalled";
      delete msg.voiceInfo;
      delete msg.fileInfo;

      await this.saveMessages(targetRoom);
      return json({ ok: true, state: this.buildState(uid, targetRoom) });
    }

    // ---------- 图片/文件上传 ----------
    if (url.pathname === "/api/upload" && request.method === "POST") {
      try {
        const form = await request.formData();
        const file = form.get("file");
        if (!file) return json({ error: "没有文件" }, 400);

        const origName = (file.name || "file").slice(0, 80);
        const ext = origName.includes(".") ? origName.split(".").pop() : "bin";
        const key = "img_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8) + "." + ext;

        if (this.env && this.env.IMAGES && typeof this.env.IMAGES.put === "function") {
          await this.env.IMAGES.put(key, file.stream(), {
            httpMetadata: { contentType: file.type || "application/octet-stream" }
          });
          return json({ url: "/img/" + key, name: origName, size: file.size || 0, type: file.type || "" });
        }

        const buf = await file.arrayBuffer();
        await this.ctx.storage.put("img:" + key, buf);
        await this.ctx.storage.put("imgtype:" + key, file.type || "application/octet-stream");
        return json({ url: "/img/" + key, name: origName, size: file.size || buf.byteLength, type: file.type || "" });
      } catch (err) {
        return json({ error: "上传失败: " + err.message }, 500);
      }
    }

    // ---------- 读取图片/文件 ----------
    if (url.pathname.startsWith("/img/") && request.method === "GET") {
      const key = url.pathname.slice(5);
      if (this.env && this.env.IMAGES && typeof this.env.IMAGES.get === "function") {
        const obj = await this.env.IMAGES.get(key);
        if (obj) {
          const headers = new Headers();
          obj.writeHttpMetadata(headers);
          headers.set("cache-control", "public, max-age=31536000");
          return new Response(obj.body, { headers });
        }
      }
      const buf = await this.ctx.storage.get("img:" + key);
      if (!buf) return new Response("Not Found", { status: 404 });
      const type = (await this.ctx.storage.get("imgtype:" + key)) || "application/octet-stream";
      return new Response(buf, {
        headers: { "content-type": type, "cache-control": "public, max-age=31536000" }
      });
    }

    // ---------- 语音通话：发起 ----------
    if (url.pathname === "/api/call/start" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const targetId = body.targetId;
      const type = body.type === "video" ? "video" : "voice";
      const me = this.users[uid];
      const target = this.users[targetId];
      if (!me || !target) return json({ error: "用户不存在" }, 404);
      if (uid === targetId) return json({ error: "不能呼叫自己" }, 400);
      if (!me.friends.includes(targetId)) return json({ error: "只能呼叫好友" }, 403);

      for (const c of Object.values(this.calls)) {
        if (c.status === "ended") continue;
        if (c.fromId === uid || c.toId === uid) return json({ error: "你正在通话中" }, 400);
        if (c.toId === targetId && c.status === "ringing") return json({ error: "对方正在被呼叫" }, 400);
      }

      const callId = "call_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
      this.calls[callId] = {
        id: callId,
        fromId: uid,
        toId: targetId,
        fromName: me.nickname,
        fromAvatar: me.avatarUrl || DEFAULT_AVATAR,
        toName: target.nickname,
        toAvatar: target.avatarUrl || DEFAULT_AVATAR,
        type,
        status: "ringing",
        createdAt: Date.now(),
        answeredAt: 0,
        endedAt: 0,
        signalsFor: { [uid]: [], [targetId]: [] }
      };
      return json({ ok: true, callId });
    }

    // ---------- 语音通话：接听 ----------
    if (url.pathname === "/api/call/answer" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const callId = body.callId;
      const c = this.calls[callId];
      if (!c || c.status !== "ringing") return json({ error: "通话不存在或已结束" }, 404);
      if (c.toId !== uid) return json({ error: "无权接听" }, 403);
      c.status = "active";
      c.answeredAt = Date.now();
      if (!c.signalsFor[c.fromId]) c.signalsFor[c.fromId] = [];
      c.signalsFor[c.fromId].push({ from: uid, data: { type: "answered" } });
      return json({ ok: true });
    }

    // ---------- 语音通话：信令 ----------
    if (url.pathname === "/api/call/signal" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const callId = body.callId;
      const data = body.data;
      const c = this.calls[callId];
      if (!c || c.status === "ended") return json({ error: "通话已结束" }, 404);
      if (c.fromId !== uid && c.toId !== uid) return json({ error: "无权" }, 403);
      const otherId = uid === c.fromId ? c.toId : c.fromId;
      if (!c.signalsFor[otherId]) c.signalsFor[otherId] = [];
      c.signalsFor[otherId].push({ from: uid, data });
      return json({ ok: true });
    }

    // ---------- 语音通话：结束 ----------
    if (url.pathname === "/api/call/end" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const uid = body.uid;
      const callId = body.callId;
      const c = this.calls[callId];
      if (!c) return json({ ok: true });
      if (c.status === "ended") return json({ ok: true });
      c.status = "ended";
      c.endedAt = Date.now();
      const otherId = uid === c.fromId ? c.toId : c.fromId;
      if (!c.signalsFor[otherId]) c.signalsFor[otherId] = [];
      c.signalsFor[otherId].push({ from: uid, data: { type: "ended" } });
      return json({ ok: true });
    }

    // ---------- 管理：状态 ----------
    if (url.pathname === "/api/admin/state" && request.method === "GET") {
      const uid = url.searchParams.get("uid") || "";
      const me = this.users[uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const now = Date.now();
      return json({
        ok: true,
        users: Object.values(this.users).map(u => ({
          id: u.id,
          qq: u.qq,
          nickname: u.nickname,
          avatarUrl: u.avatarUrl || DEFAULT_AVATAR,
          isAdmin: !!u.isAdmin,
          online: now - u.lastSeen < ONLINE_WINDOW,
          lastSeen: u.lastSeen,
          friendCount: u.friends.length,
          groupCount: u.groups.length
        })).sort((a, b) => Number(a.qq) - Number(b.qq)),
        codes: this.authCodes,
        settings: this.settings
      });
    }

    // ---------- 管理：添加验证码 ----------
    if (url.pathname === "/api/admin/code/add" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const code = String(body.code || "").trim().slice(0, 32);
      if (!code) return json({ error: "请输入验证码" }, 400);
      if (this.authCodes[code]) return json({ error: "验证码已存在" }, 400);
      this.authCodes[code] = {
        code,
        maxUses: Math.max(0, Number(body.maxUses) || 0),
        used: 0,
        expiresAt: Number(body.expiresAt) || 0,
        createdBy: body.uid,
        createdAt: Date.now(),
        active: true,
        note: String(body.note || "").slice(0, 60)
      };
      await this.ctx.storage.put("authCodes", this.authCodes);
      return json({ ok: true });
    }

    // ---------- 管理：删除验证码 ----------
    if (url.pathname === "/api/admin/code/remove" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const code = String(body.code || "");
      if (code === DEFAULT_AUTH_CODE) return json({ error: "默认验证码不可删除" }, 400);
      delete this.authCodes[code];
      await this.ctx.storage.put("authCodes", this.authCodes);
      return json({ ok: true });
    }

    // ---------- 管理：新增账户 ----------
    if (url.pathname === "/api/admin/account/create" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const nickname = String(body.nickname || "").trim().slice(0, 16);
      if (!nickname) return json({ error: "请输入昵称" }, 400);
      if (Object.values(this.users).some(u => u.nickname === nickname)) {
        return json({ error: "昵称已存在" }, 400);
      }
      if (Object.keys(this.users).length >= this.maxUsers()) {
        return json({ error: "账户已满" }, 400);
      }
      const uid = "u_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
      const qq = String(this.meta.nextQQ++);
      this.users[uid] = {
        id: uid,
        qq,
        nickname,
        avatarUrl: DEFAULT_AVATAR,
        profile: { bio: "", gender: "", zodiac: "", occupation: "", location: "" },
        friends: [],
        groups: [],
        reads: {},
        joinedSeq: 0,
        lastSeen: 0,
        isAdmin: qq === MANAGER_QQ
      };
      await this.saveAll();
      return json({ ok: true, user: { id: uid, qq, nickname } });
    }

    // ---------- 管理：删除账户 ----------
    if (url.pathname === "/api/admin/account/remove" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const targetId = body.targetId;
      const target = this.users[targetId];
      if (!target) return json({ error: "用户不存在" }, 404);
      if (String(target.qq) === MANAGER_QQ) return json({ error: "不能删除管理员主账号" }, 400);

      delete this.users[targetId];
      for (const u of Object.values(this.users)) {
        u.friends = u.friends.filter(id => id !== targetId);
        const keptGroups = [];
        for (const gid of u.groups) {
          const g = this.groups[gid];
          if (!g) continue;
          g.members = g.members.filter(m => m !== targetId);
          delete g.joinedSeqMap[targetId];
          if (g.members.length === 0) delete this.groups[gid];
          else keptGroups.push(gid);
        }
        u.groups = keptGroups;
      }
      const removedRooms = [];
      for (const key of Object.keys(this.messages)) {
        if (key.startsWith("dm__")) {
          const parts = key.slice(4).split("__");
          if (parts.includes(targetId)) {
            delete this.messages[key];
            removedRooms.push("msg:" + key);
          }
        }
      }
      if (removedRooms.length) await this.ctx.storage.delete(removedRooms);
      for (const [rid, r] of Object.entries(this.friendRequests)) {
        if (r.from === targetId || r.to === targetId) delete this.friendRequests[rid];
      }
      await this.saveAll();
      return json({ ok: true });
    }

    // ---------- 管理：设置管理员 ----------
    if (url.pathname === "/api/admin/account/setAdmin" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const target = this.users[body.targetId];
      if (!target) return json({ error: "用户不存在" }, 404);
      if (String(target.qq) === MANAGER_QQ && body.isAdmin === false) {
        return json({ error: "不能取消管理员主账号权限" }, 400);
      }
      target.isAdmin = !!body.isAdmin;
      await this.saveUsers();
      return json({ ok: true });
    }

    // ---------- 管理：清空私聊数据 ----------
    if (url.pathname === "/api/admin/clear/private" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const targetUid = body.targetUid || null;
      let cleared = 0;
      const removedRooms = [];
      for (const key of Object.keys(this.messages)) {
        if (!key.startsWith("dm__")) continue;
        if (targetUid) {
          const parts = key.slice(4).split("__");
          if (!parts.includes(targetUid)) continue;
        }
        delete this.messages[key];
        removedRooms.push("msg:" + key);
        cleared++;
      }
      if (removedRooms.length) await this.ctx.storage.delete(removedRooms);
      // 清理相关已读记录
      for (const u of Object.values(this.users)) {
        if (!u.reads) continue;
        for (const key of Object.keys(u.reads)) {
          if (key.startsWith("dm__")) {
            if (targetUid) {
              const parts = key.slice(4).split("__");
              if (parts.includes(targetUid)) delete u.reads[key];
            } else {
              delete u.reads[key];
            }
          }
        }
      }
      await this.saveAll();
      return json({ ok: true, cleared });
    }

    // ---------- 管理：清空大厅 ----------
    if (url.pathname === "/api/admin/clear/lobby" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      this.messages.lobby = [];
      await this.saveMessages("lobby");
      return json({ ok: true });
    }

    // ---------- 管理：清空群聊 ----------
    if (url.pathname === "/api/admin/clear/group" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      const gid = body.groupId;
      if (gid) {
        this.messages["group__" + gid] = [];
        await this.saveMessages("group__" + gid);
      } else {
        const batch = {};
        for (const key of Object.keys(this.messages)) {
          if (key.startsWith("group__")) {
            this.messages[key] = [];
            batch["msg:" + key] = [];
          }
        }
        if (Object.keys(batch).length) await this.ctx.storage.put(batch);
      }
      return json({ ok: true });
    }

    // ---------- 管理：系统设置 ----------
    if (url.pathname === "/api/admin/settings" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const me = this.users[body.uid];
      if (!me || !me.isAdmin) return json({ error: "无管理权限" }, 403);
      if (body.maxUsers !== undefined) {
        const n = Number(body.maxUsers);
        if (!Number.isNaN(n) && n >= 1 && n <= 1000) {
          this.settings.maxUsers = n;
        }
      }
      await this.ctx.storage.put("settings", this.settings);
      return json({ ok: true, settings: this.settings });
    }

    return new Response("Not Found", { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/manifest.webmanifest") {
      return new Response(JSON.stringify({
        name: "QQ企业版",
        short_name: "QQ企业版",
        start_url: "/",
        display: "standalone",
        background_color: "#f4f7fb",
        theme_color: "#0066ff",
        icons: [
          { src: BRAND_ICON, sizes: "192x192", type: "image/png", purpose: "any" },
          { src: BRAND_ICON, sizes: "512x512", type: "image/png", purpose: "any" }
        ]
      }), {
        headers: {
          "content-type": "application/manifest+json; charset=utf-8",
          "cache-control": "public, max-age=3600"
        }
      });
    }

    if (url.pathname === "/favicon.ico") {
      return Response.redirect(BRAND_ICON, 302);
    }

    if (url.pathname === "/") {
      return new Response(renderHTML(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store, no-cache, must-revalidate", "pragma": "no-cache" }
      });
    }

    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/img/")) {
      if (!env.CHAT_SERVER) {
        return json({
          error: "尚未绑定 Durable Object。请在 Worker 后台 Settings -> Bindings 添加 Durable Object：变量名 CHAT_SERVER，类名 ChatServer。"
        }, 500);
      }
      const id = env.CHAT_SERVER.idFromName("global-qq-hub");
      const stub = env.CHAT_SERVER.get(id);
      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  }
};

function renderHTML() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
<meta name="theme-color" content="#0066ff" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="default" />
<meta name="apple-mobile-web-app-title" content="QQ企业版" />
<meta name="mobile-web-app-capable" content="yes" />
<meta name="format-detection" content="telephone=no" />
<link rel="icon" type="image/png" href="${BRAND_ICON}" />
<link rel="shortcut icon" href="${BRAND_ICON}" />
<link rel="apple-touch-icon" sizes="180x180" href="${BRAND_ICON}" />
<link rel="apple-touch-icon" href="${BRAND_ICON}" />
<link rel="manifest" href="/manifest.webmanifest" />
<title>QQ企业版</title>
<style>
  :root {
    --brand: #0066ff;
    --brand-deep: #0052d9;
    --brand-soft: #e8f2ff;
    --bg: #eef3fa;
    --border: #e3eaf3;
    --text: #1a2230;
    --sub: #7a8799;
    --green: #22c55e;
    --red: #ef4444;
    --safe-top: env(safe-area-inset-top, 0px);
    --safe-bottom: env(safe-area-inset-bottom, 0px);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
    color: var(--text);
    background: linear-gradient(160deg, #e7f0ff 0%, #f4f8ff 55%, #eaf1fb 100%);
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  button, input, textarea, select { font-family: inherit; }

  .auth-screen {
    position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
    padding: calc(20px + var(--safe-top)) 20px calc(20px + var(--safe-bottom)); z-index: 100;
    background: linear-gradient(160deg, #e7f0ff, #f5f9ff);
  }
  .auth-card {
    width: min(400px, 100%); background: rgba(255,255,255,0.96); border-radius: 24px;
    padding: 30px 26px 26px; box-shadow: 0 24px 64px rgba(0,70,170,0.14);
    border: 1px solid rgba(255,255,255,0.9); text-align: center;
  }
  .auth-logo-wrap {
    width: 84px; height: 84px; border-radius: 22px; margin: 0 auto 14px;
    background: #fff; display: flex; align-items: center; justify-content: center;
    box-shadow: 0 10px 26px rgba(0,102,255,0.18); border: 1px solid #e3efff; overflow: hidden;
  }
  .auth-logo-wrap img { width: 68px; height: 68px; object-fit: contain; border-radius: 16px; }
  .auth-brand-row { display: flex; align-items: center; justify-content: center; gap: 8px; margin-bottom: 6px; }
  .auth-card h1 { font-size: 23px; font-weight: 700; letter-spacing: 0.5px; }
  .official-tag {
    font-size: 10px; color: var(--brand); background: var(--brand-soft);
    border: 1px solid #cfe4ff; padding: 2px 7px; border-radius: 99px; font-weight: 600;
  }
  .auth-card p.sub { font-size: 13px; color: var(--sub); margin-bottom: 22px; line-height: 1.5; }
  .auth-field { margin-bottom: 14px; text-align: left; }
  .auth-field label { display: block; font-size: 12px; color: var(--sub); margin-bottom: 6px; font-weight: 500; }
  .auth-input {
    display: flex; align-items: center; gap: 8px; border: 1px solid #d8e3f0;
    background: #fff; border-radius: 12px; padding: 0 12px; height: 46px; transition: 0.16s;
  }
  .auth-input:focus-within { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(0,102,255,0.12); }
  .auth-input svg { width: 17px; height: 17px; color: #94a3b8; flex-shrink: 0; }
  .auth-input input { flex: 1; border: none; outline: none; font-size: 14px; background: transparent; color: var(--text); }
  .auth-btn {
    width: 100%; height: 46px; border: none; border-radius: 12px;
    background: linear-gradient(135deg, #1677ff, #0052d9); color: #fff;
    font-size: 15px; font-weight: 600; cursor: pointer; margin-top: 8px;
    box-shadow: 0 8px 20px rgba(0,90,220,0.25);
  }
  .auth-btn:active { transform: scale(0.99); }
  .auth-err { color: var(--red); font-size: 12px; min-height: 18px; margin-top: 10px; line-height: 1.5; }
  .auth-foot { margin-top: 16px; font-size: 11px; color: #94a3b8; }

  .app-screen { display: none; height: 100dvh; padding: calc(10px + var(--safe-top)) 10px calc(10px + var(--safe-bottom)); }
  .app-screen.active { display: flex; }
  .qq-window {
    width: 100%; height: 100%; background: #fff; border-radius: 18px;
    box-shadow: 0 18px 50px rgba(15,40,80,0.12); overflow: hidden;
    display: flex; border: 1px solid rgba(255,255,255,0.9);
  }

  .nav-rail {
    width: 64px; background: #f1f5fb; border-right: 1px solid var(--border);
    display: flex; flex-direction: column; align-items: center;
    padding: 14px 0; gap: 8px; flex-shrink: 0;
  }
  .nav-avatar {
    width: 42px; height: 42px; border-radius: 50%; object-fit: cover;
    cursor: pointer; border: 2px solid #fff;
    box-shadow: 0 4px 10px rgba(0,102,255,0.18); margin-bottom: 6px; background: #e8f2ff;
  }
  .nav-btn {
    width: 42px; height: 42px; border: none; background: transparent;
    border-radius: 12px; color: #64748b; display: flex; align-items: center;
    justify-content: center; cursor: pointer; position: relative; transition: 0.16s;
  }
  .nav-btn:hover { background: rgba(0,102,255,0.08); color: var(--brand); }
  .nav-btn.active { background: #dbeaff; color: var(--brand); }
  .nav-btn svg { width: 21px; height: 21px; }
  .nav-btn .dot {
    position: absolute; top: 3px; right: 3px; min-width: 16px; height: 16px;
    padding: 0 4px; border-radius: 99px; background: var(--red); color: #fff;
    font-size: 10px; display: flex; align-items: center; justify-content: center;
    border: 1.5px solid #f1f5fb;
  }
  .nav-spacer { flex: 1; }

  .side-pane {
    width: 300px; background: #f8fafd; border-right: 1px solid var(--border);
    display: flex; flex-direction: column; flex-shrink: 0;
  }
  .side-tabs { display: flex; padding: 10px 12px 0; gap: 6px; }
  .side-tab {
    flex: 1; text-align: center; padding: 8px 0; font-size: 13px;
    border-radius: 9px; cursor: pointer; color: var(--sub); font-weight: 600; transition: 0.15s;
  }
  .side-tab.active { background: var(--brand-soft); color: var(--brand); }
  .side-top { padding: 10px 12px; display: flex; gap: 6px; }
  .search-box {
    flex: 1; height: 36px; background: #eaf1f9; border-radius: 10px;
    display: flex; align-items: center; gap: 8px; padding: 0 10px;
    border: 1px solid transparent;
  }
  .search-box:focus-within { background: #fff; border-color: var(--brand); }
  .search-box input { border: none; background: transparent; outline: none; width: 100%; font-size: 13px; }
  .create-group-btn {
    width: 36px; height: 36px; border: none; border-radius: 10px;
    background: var(--brand); color: #fff; cursor: pointer; font-size: 18px;
    display: flex; align-items: center; justify-content: center;
  }
  .side-scroll { flex: 1; overflow-y: auto; padding: 4px 8px 10px; }
  .section-title {
    font-size: 11px; color: #8b98ab; padding: 8px 8px 4px;
    display: flex; justify-content: space-between; align-items: center;
    font-weight: 600; letter-spacing: 0.2px;
  }
  .conv-item, .member-item {
    display: flex; align-items: center; gap: 10px; padding: 9px 10px;
    border-radius: 12px; cursor: pointer; margin-bottom: 2px; transition: 0.14s;
    position: relative;
  }
  .conv-item:hover, .member-item:hover { background: #eaf3fd; }
  .conv-item.active { background: #dcecff; }
  .avatar-sm { width: 42px; height: 42px; border-radius: 50%; object-fit: cover; flex-shrink: 0; background: #e2e8f0; }
  .avatar-wrap { position: relative; flex-shrink: 0; }
  .status-dot {
    position: absolute; right: 0; bottom: 0; width: 10px; height: 10px;
    border-radius: 50%; background: var(--green); border: 2px solid #fff;
  }
  .status-dot.off { background: #cbd5e1; }
  .conv-main { flex: 1; min-width: 0; }
  .conv-top { display: flex; justify-content: space-between; gap: 6px; align-items: center; }
  .conv-name { font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .conv-time { font-size: 11px; color: #9aa6b8; flex-shrink: 0; }
  .conv-preview { margin-top: 3px; font-size: 12px; color: var(--sub); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .conv-unread {
    min-width: 18px; height: 18px; padding: 0 5px; border-radius: 99px;
    background: var(--red); color: #fff; font-size: 11px; font-weight: 600;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .mini-btn {
    border: none; background: #e8f2ff; color: var(--brand); border-radius: 8px;
    padding: 5px 9px; font-size: 11px; cursor: pointer; flex-shrink: 0; font-weight: 600;
  }
  .mini-btn:hover { background: #d4e6ff; }
  .mini-btn.gray { background: #eef2f7; color: #64748b; }
  .mini-btn.danger { background: #fee2e2; color: #b91c1c; }

  .me-card {
    border-top: 1px solid var(--border); padding: 10px 12px;
    display: flex; align-items: center; gap: 10px; background: #fff;
  }
  .me-card-info { flex: 1; min-width: 0; }
  .me-card-name { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .me-card-qq { font-size: 11px; color: var(--sub); margin-top: 1px; }
  .logout-btn {
    border: 1px solid #dce5f0; background: #fff; color: var(--sub);
    border-radius: 8px; padding: 5px 8px; font-size: 11px; cursor: pointer;
  }
  .logout-btn:hover { color: var(--red); border-color: #ffc9c9; }

  .chat-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; background: #f4f7fb; position: relative; }
  .chat-header {
    height: 62px; background: #fff; border-bottom: 1px solid var(--border);
    padding: 0 18px; display: flex; align-items: center;
    justify-content: space-between; flex-shrink: 0;
  }
  .chat-header-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
  .chat-title-area {
    display: flex; align-items: center; gap: 10px; min-width: 0;
    cursor: pointer; padding: 6px 8px; border-radius: 10px; transition: 0.15s;
  }
  .chat-title-area:hover { background: #f2f7ff; }
  .chat-title { font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 6px; }
  .chat-title svg { width: 16px; height: 16px; color: var(--sub); }
  .chat-sub { font-size: 12px; color: var(--sub); margin-top: 2px; }
  .header-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .header-btn {
    width: 34px; height: 34px; border: none; background: transparent;
    border-radius: 9px; color: #607086; display: flex; align-items: center;
    justify-content: center; cursor: pointer;
  }
  .header-btn:hover { background: #eef5ff; color: var(--brand); }
  .header-btn svg { width: 19px; height: 19px; }
  .mobile-only { display: none; }

  .chat-search-bar {
    display: none; align-items: center; gap: 8px; background: #fff;
    border-bottom: 1px solid var(--border); padding: 8px 14px; flex-shrink: 0;
  }
  .chat-search-bar.show { display: flex; }
  .chat-search-bar input {
    flex: 1; border: 1px solid #d8e3f0; border-radius: 9px;
    padding: 7px 10px; font-size: 13px; outline: none;
  }
  .chat-search-bar input:focus { border-color: var(--brand); }
  .chat-search-count { font-size: 12px; color: var(--sub); }
  .chat-search-close {
    border: none; background: transparent; color: #64748b;
    font-size: 18px; cursor: pointer; padding: 0 4px;
  }

  .msg-stage {
    flex: 1; overflow-y: auto; padding: 20px 22px;
    display: flex; flex-direction: column; gap: 16px;
    position: relative;
  }
  .msg-stage.drag-over { background: #eaf3ff; outline: 2px dashed var(--brand); outline-offset: -8px; }
  .msg-row { display: flex; align-items: flex-start; gap: 10px; max-width: 78%; }
  .msg-row.self { align-self: flex-end; flex-direction: row-reverse; }
  .msg-avatar { width: 36px; height: 36px; border-radius: 50%; object-fit: cover; flex-shrink: 0; background: #e2e8f0; cursor: pointer; }
  .msg-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .msg-row.self .msg-body { align-items: flex-end; }
  .msg-meta { font-size: 11px; color: #93a0b4; display: flex; gap: 6px; align-items: center; }
  .msg-sender { cursor: pointer; font-weight: 500; }
  .msg-sender:hover { color: var(--brand); }
  .qq-tag { background: var(--brand-soft); color: var(--brand); border-radius: 99px; padding: 1px 6px; font-size: 10px; font-weight: 500; }
  .msg-menu-btn {
    border: none; background: transparent; color: #94a3b8;
    cursor: pointer; font-size: 14px; padding: 0 4px; line-height: 1;
    opacity: 0; transition: 0.15s;
  }
  .msg-row:hover .msg-menu-btn { opacity: 1; }
  .msg-bubble {
    padding: 10px 14px; border-radius: 14px; background: #fff;
    border: 1px solid #e8eef6; font-size: 14px; line-height: 1.55;
    word-break: break-word; white-space: pre-wrap; border-top-left-radius: 4px;
    box-shadow: 0 1px 3px rgba(20,40,70,0.03); max-width: 100%;
  }
  .msg-row.self .msg-bubble {
    background: linear-gradient(135deg, #1677ff, #0052d9);
    color: #fff; border: none; border-top-left-radius: 14px;
    border-top-right-radius: 4px; box-shadow: 0 4px 12px rgba(0,90,220,0.2);
  }
  .msg-bubble img { max-width: 220px; max-height: 240px; border-radius: 8px; display: block; cursor: zoom-in; }
  .msg-bubble audio { max-width: 220px; outline: none; }
  .msg-read { font-size: 10px; color: #94a3b8; margin-top: 2px; }
  .reply-quote {
    background: rgba(0,0,0,0.05); border-left: 2px solid var(--brand);
    padding: 4px 8px; border-radius: 4px; font-size: 12px;
    color: #555; margin-bottom: 6px; line-height: 1.4;
  }
  .msg-row.self .reply-quote {
    background: rgba(255,255,255,0.18); border-left-color: rgba(255,255,255,0.8); color: #f0f7ff;
  }
  .msg-recalled {
    align-self: center; font-size: 12px; color: #94a3b8;
    background: rgba(148,163,184,0.12); padding: 4px 12px; border-radius: 99px;
  }
  .voice-msg { display: flex; align-items: center; gap: 8px; min-width: 120px; }
  .voice-dur { font-size: 12px; opacity: 0.8; }
  .file-msg {
    display: flex; align-items: center; gap: 10px; text-decoration: none;
    color: inherit; min-width: 140px;
  }
  .file-msg .file-icon {
    width: 34px; height: 34px; border-radius: 8px; background: rgba(0,102,255,0.1);
    display: flex; align-items: center; justify-content: center; font-size: 18px; flex-shrink: 0;
  }
  .file-msg .file-info { min-width: 0; }
  .file-msg .file-name { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .file-msg .file-size { font-size: 11px; opacity: 0.75; }

  .unread-banner {
    display: none; position: absolute; left: 50%; bottom: 190px; transform: translateX(-50%);
    background: var(--brand); color: #fff; border: none; border-radius: 99px;
    padding: 8px 18px; font-size: 12px; font-weight: 600; cursor: pointer;
    box-shadow: 0 8px 22px rgba(0,90,220,0.35); z-index: 30; white-space: nowrap;
  }
  .unread-banner.show { display: block; }

  .typing-indicator {
    display: none; padding: 4px 16px; font-size: 12px; color: var(--brand);
    background: #fff; border-top: 1px solid var(--border);
  }
  .typing-indicator.show { display: block; }

  .composer {
    background: #fff; border-top: 1px solid var(--border);
    display: flex; flex-direction: column; flex-shrink: 0; position: relative;
    min-height: 168px;
  }
  .toolbar {
    height: 40px; padding: 0 12px; display: flex; align-items: center;
    gap: 4px; border-bottom: 1px solid #f1f4f9;
  }
  .tool-btn {
    width: 32px; height: 32px; border: none; background: transparent;
    border-radius: 8px; color: #607086; display: flex; align-items: center;
    justify-content: center; cursor: pointer;
  }
  .tool-btn:hover { background: #eef5ff; color: var(--brand); }
  .tool-btn.recording { background: #fee2e2; color: #b91c1c; }
  .tool-btn svg { width: 18px; height: 18px; }
  .emoji-pop {
    position: absolute; left: 12px; bottom: 48px; background: #fff;
    border: 1px solid var(--border); border-radius: 12px; padding: 8px;
    display: none; grid-template-columns: repeat(6, 32px); gap: 4px;
    box-shadow: 0 12px 30px rgba(0,0,0,0.14); z-index: 20;
  }
  .emoji-pop.show { display: grid; }
  .emoji-pop button {
    border: none; background: transparent; font-size: 18px;
    width: 32px; height: 32px; border-radius: 8px; cursor: pointer;
  }
  .emoji-pop button:hover { background: #eef5ff; }
  .reply-bar {
    display: none; align-items: center; gap: 8px;
    background: #f2f7ff; border-left: 3px solid var(--brand);
    margin: 6px 12px 0; padding: 6px 10px; border-radius: 6px;
    font-size: 12px; color: #475569;
  }
  .reply-bar.show { display: flex; }
  .reply-bar-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .reply-bar-close {
    border: none; background: transparent; color: #64748b;
    cursor: pointer; font-size: 16px; line-height: 1;
  }
  .composer textarea {
    flex: 1; border: none; outline: none; resize: none;
    padding: 10px 16px; font-size: 14px; line-height: 1.55;
    background: transparent; color: var(--text); min-height: 74px;
  }
  .composer-footer {
    height: 44px; padding: 0 16px 8px; display: flex;
    align-items: center; justify-content: flex-end; gap: 10px;
  }
  .send-btn {
    display: inline-flex; align-items: center; gap: 6px;
    background: linear-gradient(135deg, #1677ff, #0052d9);
    color: #fff; border: none; border-radius: 9px;
    padding: 8px 18px; font-size: 13px; font-weight: 600;
    cursor: pointer; box-shadow: 0 4px 12px rgba(0,90,220,0.22);
  }
  .send-btn svg { width: 15px; height: 15px; }

  .voice-recording-bar {
    display: none; align-items: center; gap: 10px;
    background: #fff1f1; border-top: 1px solid #ffd9d9;
    padding: 8px 16px; font-size: 13px; color: #b91c1c;
  }
  .voice-recording-bar.show { display: flex; }
  .rec-dot {
    width: 10px; height: 10px; border-radius: 50%; background: #ef4444;
    animation: recPulse 1s infinite;
  }
  @keyframes recPulse { 0%,100%{opacity:1;} 50%{opacity:0.35;} }
  .voice-recording-bar .rec-time { font-variant-numeric: tabular-nums; font-weight: 600; }
  .voice-recording-bar button {
    border: none; border-radius: 8px; padding: 5px 12px; cursor: pointer; font-size: 12px;
  }
  .voice-recording-bar .rec-send { background: var(--brand); color: #fff; margin-left: auto; }
  .voice-recording-bar .rec-cancel { background: #e5e7eb; color: #475569; }

  .modal-mask {
    position: fixed; inset: 0; background: rgba(15,25,45,0.42);
    display: none; align-items: center; justify-content: center;
    z-index: 150; padding: 16px;
  }
  .modal-mask.show { display: flex; }
  .modal-card {
    width: min(420px, 100%); background: #fff; border-radius: 18px;
    padding: 22px; box-shadow: 0 24px 60px rgba(0,0,0,0.2);
    max-height: 88vh; display: flex; flex-direction: column;
  }
  .modal-card h3 { font-size: 16px; margin-bottom: 14px; font-weight: 700; }
  .modal-field { margin-bottom: 10px; }
  .modal-field label { display: block; font-size: 12px; color: var(--sub); margin-bottom: 4px; font-weight: 500; }
  .modal-field input, .modal-field textarea, .modal-field select {
    width: 100%; border: 1px solid #d8e3f0; border-radius: 10px;
    padding: 9px 12px; font-size: 14px; outline: none; resize: none; background: #fff;
  }
  .modal-field input:focus, .modal-field textarea:focus, .modal-field select:focus { border-color: var(--brand); }
  .modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 16px; }
  .btn-ghost { background: #f1f4f8; border: none; padding: 9px 16px; border-radius: 10px; cursor: pointer; font-size: 13px; color: #475569; }
  .btn-primary { background: var(--brand); color: #fff; border: none; padding: 9px 16px; border-radius: 10px; cursor: pointer; font-size: 13px; font-weight: 600; }
  .btn-danger { background: #fee2e2; color: #b91c1c; border: none; padding: 9px 16px; border-radius: 10px; cursor: pointer; font-size: 13px; }

  .card-user { text-align: center; }
  .card-user img { width: 72px; height: 72px; border-radius: 50%; object-fit: cover; margin-bottom: 10px; background: #e2e8f0; }
  .card-user h3 { margin-bottom: 4px; }
  .card-user .card-qq { font-size: 12px; color: var(--sub); margin-bottom: 12px; }
  .card-bio {
    font-size: 13px; color: #475569; line-height: 1.55;
    background: #f4f8fd; border-radius: 10px; padding: 10px 12px;
    text-align: left; margin-bottom: 12px; white-space: pre-wrap;
  }
  .card-tags { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; margin-bottom: 14px; }
  .card-tag {
    font-size: 11px; color: #475569; background: #eef4fb;
    border: 1px solid #dce8f6; padding: 3px 8px; border-radius: 99px;
  }

  .room-member-list { overflow-y: auto; margin: 0 -4px; padding: 0 4px; }
  .room-member-row {
    display: flex; align-items: center; gap: 10px;
    padding: 9px 6px; border-bottom: 1px solid #f1f4f9;
  }
  .room-member-row:last-child { border-bottom: none; }

  .call-card { text-align: center; width: min(340px, 100%); }
  .call-avatar-wrap { margin: 4px auto 14px; width: 96px; height: 96px; }
  .call-avatar-wrap img {
    width: 96px; height: 96px; border-radius: 50%; object-fit: cover;
    border: 3px solid #e8f2ff; box-shadow: 0 10px 28px rgba(0,102,255,0.18);
  }
  .call-status { font-size: 13px; color: var(--sub); margin-top: 4px; }
  .call-timer { font-size: 15px; font-weight: 600; color: var(--brand); margin-top: 8px; font-variant-numeric: tabular-nums; }
  .call-actions { display: flex; justify-content: center; gap: 14px; margin-top: 20px; }
  .call-btn {
    min-width: 90px; height: 42px; border: none; border-radius: 99px;
    font-size: 14px; font-weight: 600; cursor: pointer;
  }
  .call-btn.accept { background: #22c55e; color: #fff; }
  .call-btn.reject { background: #ef4444; color: #fff; }
  .call-btn.hangup { background: #ef4444; color: #fff; }

  .admin-tabs { display: flex; gap: 6px; margin-bottom: 12px; flex-wrap: wrap; }
  .admin-tab {
    border: none; background: #f1f4f8; color: #64748b; border-radius: 8px;
    padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .admin-tab.active { background: var(--brand-soft); color: var(--brand); }
  .admin-body { flex: 1; overflow-y: auto; margin: 0 -4px; padding: 0 4px; font-size: 13px; }
  .admin-row {
    display: flex; align-items: center; gap: 8px; padding: 9px 6px;
    border-bottom: 1px solid #f1f4f9;
  }
  .admin-row:last-child { border-bottom: none; }
  .admin-row .info { flex: 1; min-width: 0; }
  .admin-row .name { font-weight: 600; font-size: 13px; }
  .admin-row .sub { font-size: 11px; color: var(--sub); margin-top: 2px; }
  .admin-section-title { font-size: 12px; font-weight: 700; color: #475569; margin: 10px 0 6px; }

  #msgContextMenu {
    position: fixed; z-index: 300; background: #fff;
    border: 1px solid var(--border); border-radius: 12px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.16); padding: 6px 0;
    display: none; min-width: 130px;
  }
  #msgContextMenu button {
    display: block; width: 100%; border: none; background: transparent;
    padding: 10px 18px; text-align: left; font-size: 14px;
    color: var(--text); cursor: pointer;
  }
  #msgContextMenu button:hover { background: #f2f7ff; color: var(--brand); }
  #msgContextMenu button.danger { color: #b91c1c; }

  .toast {
    position: fixed; top: calc(20px + var(--safe-top)); left: 50%;
    transform: translateX(-50%); background: rgba(25,35,50,0.9);
    color: #fff; padding: 9px 16px; border-radius: 99px;
    font-size: 13px; z-index: 400; display: none;
  }

  @media (max-width: 820px) {
    .app-screen { padding: 0; }
    .qq-window { border-radius: 0; height: 100dvh; border: none; }
    .nav-rail { display: none; }
    .side-pane { width: 100%; border-right: none; display: flex; }
    .chat-pane { display: none; width: 100%; }
    body.chat-open .side-pane { display: none; }
    body.chat-open .chat-pane { display: flex; }
    .mobile-only { display: inline-flex !important; }
    .chat-header { padding: 0 8px; height: 56px; }
    .msg-stage { padding: 14px 12px; }
    .msg-row { max-width: 88%; }
    .msg-menu-btn { opacity: 1; }
    .composer { min-height: 150px; padding-bottom: var(--safe-bottom); }
    .side-tabs { padding-top: 12px; }
    .modal-card { width: 100%; max-height: 90vh; }
    .unread-banner { bottom: 170px; }
  }
</style>
</head>
<body>

<div class="auth-screen" id="authScreen">
  <div class="auth-card">
    <div class="auth-logo-wrap">
      <img src="${BRAND_ICON}" alt="QQ企业版" />
    </div>
    <div class="auth-brand-row">
      <h1>QQ企业版</h1>
      <span class="official-tag">企业官方</span>
    </div>
    <p class="sub">企业级安全即时通讯 · 内部协同办公平台</p>

    <div class="auth-field">
      <label>企业成员昵称</label>
      <div class="auth-input">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
        <input id="authNickname" maxlength="16" placeholder="请输入您的姓名或昵称" />
      </div>
    </div>

    <div class="auth-field">
      <label>企业邀请码 / 验证码</label>
      <div class="auth-input">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        <input id="authCode" maxlength="32" placeholder="请输入验证码" onkeydown="if(event.key==='Enter') submitAuth()" />
      </div>
    </div>

    <button class="auth-btn" onclick="submitAuth()">进入企业通讯</button>
    <div class="auth-err" id="authErr"></div>
    <div class="auth-foot">支持 iPhone「添加到主屏幕」作为独立 App 使用</div>
  </div>
</div>

<div class="app-screen" id="appScreen">
  <div class="qq-window">
    <aside class="nav-rail">
      <img class="nav-avatar" id="myAvatar" src="${DEFAULT_AVATAR}" title="个人资料" onclick="openProfileModal()" />
      <button class="nav-btn active" id="navMessages" title="消息" onclick="switchSideMode('messages')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      </button>
      <button class="nav-btn" id="navContacts" title="通讯录" onclick="switchSideMode('contacts')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
      </button>
      <button class="nav-btn" title="企业全员群" onclick="switchRoom('lobby'); switchSideMode('messages');">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/></svg>
      </button>
      <button class="nav-btn" title="好友申请" onclick="showFriendRequests()">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/></svg>
        <span class="dot" id="reqBadge" style="display:none;">0</span>
      </button>
      <button class="nav-btn" title="创建群聊" onclick="openCreateGroupModal()">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
      </button>
      <button class="nav-btn" id="navSettings" title="管理控制台" onclick="openAdminPanel()" style="display:none;">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
      <div class="nav-spacer"></div>
      <button class="nav-btn" title="个人资料" onclick="openProfileModal()">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
    </aside>

    <section class="side-pane">
      <div class="side-tabs">
        <div class="side-tab active" id="tabMessages" onclick="switchSideMode('messages')">消息</div>
        <div class="side-tab" id="tabContacts" onclick="switchSideMode('contacts')">通讯录</div>
      </div>
      <div class="side-top">
        <div class="search-box">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#8b98ab" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input id="searchInput" placeholder="搜索成员 / QQ号 / 群" oninput="renderSide()" />
        </div>
        <button class="create-group-btn" title="创建群聊" onclick="openCreateGroupModal()">＋</button>
      </div>
      <div class="side-scroll">
        <div id="messagesView">
          <div class="section-title"><span>会话列表</span></div>
          <div id="convList"></div>
        </div>
        <div id="contactsView" style="display:none;">
          <div id="pendingBlock"></div>
          <div class="section-title"><span>我的好友</span><span id="friendCount" style="color:var(--brand);"></span></div>
          <div id="friendList"></div>
          <div class="section-title" style="margin-top:10px;"><span>企业其他成员</span></div>
          <div id="strangerList"></div>
        </div>
      </div>
      <div class="me-card">
        <img class="avatar-sm" id="meCardAvatar" src="${DEFAULT_AVATAR}" />
        <div class="me-card-info">
          <div class="me-card-name" id="meCardName">未登录</div>
          <div class="me-card-qq" id="meCardQQ">QQ --</div>
        </div>
        <button class="logout-btn" onclick="logout()">退出</button>
      </div>
    </section>

    <main class="chat-pane">
      <header class="chat-header">
        <div class="chat-header-left">
          <button class="header-btn mobile-only" id="mobileBackBtn" title="返回列表" onclick="backToList()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <div class="chat-title-area" onclick="openRoomMembersModal()" title="点击查看群聊成员">
            <div>
              <div class="chat-title">
                <span id="chatTitle">企业全员群</span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
              </div>
              <div class="chat-sub" id="chatSub">加载中...</div>
            </div>
          </div>
        </div>
        <div class="header-actions">
          <button class="header-btn" id="callBtn" title="语音通话" onclick="startVoiceCall()" style="display:none;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
          </button>
          <button class="header-btn" title="搜索聊天记录" onclick="toggleChatSearch()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          </button>
          <button class="header-btn" title="查看群成员" onclick="openRoomMembersModal()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          </button>
          <button class="header-btn" title="刷新" onclick="pollNow(true)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
          </button>
        </div>
      </header>

      <div class="chat-search-bar" id="chatSearchBar">
        <input id="chatSearchInput" placeholder="按关键词筛选当前聊天记录..." oninput="onChatSearchInput()" />
        <span class="chat-search-count" id="chatSearchCount"></span>
        <button class="chat-search-close" onclick="toggleChatSearch()">×</button>
      </div>

      <div class="msg-stage" id="msgStage"></div>

      <button class="unread-banner" id="unreadBanner" onclick="jumpToFirstUnread()"></button>

      <div class="typing-indicator" id="typingIndicator"></div>

      <div class="voice-recording-bar" id="voiceRecordingBar">
        <span class="rec-dot"></span>
        <span class="rec-time" id="voiceRecTime">0:00</span>
        <span>录音中…</span>
        <button class="rec-cancel" onclick="stopRecording(false)">取消</button>
        <button class="rec-send" onclick="stopRecording(true)">发送</button>
      </div>

      <div class="composer">
        <div class="toolbar">
          <button class="tool-btn" title="表情" onclick="toggleEmoji()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
          </button>
          <button class="tool-btn" title="发送图片/文件" onclick="document.getElementById('fileInput').click()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
          </button>
          <input id="fileInput" type="file" accept="*/*" multiple style="display:none" onchange="onPickFile(this)" />
          <button class="tool-btn" id="voiceBtn" title="语音消息" onclick="toggleVoiceRecord()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>
          </button>
          <div class="emoji-pop" id="emojiPop">
            <button onclick="insertEmoji('😀')">😀</button>
            <button onclick="insertEmoji('😂')">😂</button>
            <button onclick="insertEmoji('👍')">👍</button>
            <button onclick="insertEmoji('🎉')">🎉</button>
            <button onclick="insertEmoji('❤️')">❤️</button>
            <button onclick="insertEmoji('🐧')">🐧</button>
            <button onclick="insertEmoji('🤝')">🤝</button>
            <button onclick="insertEmoji('📌')">📌</button>
          </div>
        </div>
        <div class="reply-bar" id="replyBar">
          <div class="reply-bar-text" id="replyBarText"></div>
          <button class="reply-bar-close" onclick="cancelReply()">×</button>
        </div>
        <textarea id="msgInput" placeholder="输入消息，按 Enter 发送" onkeydown="onInputKeydown(event)" oninput="onInputTyping()"></textarea>
        <div class="composer-footer">
          <span style="font-size:12px;color:#93a0b4;margin-right:auto;">QQ企业版 · 企业协同通讯</span>
          <button class="send-btn" onclick="sendMessage()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            发送
          </button>
        </div>
      </div>
    </main>
  </div>
</div>

<!-- 个人资料编辑 -->
<div class="modal-mask" id="profileModal">
  <div class="modal-card">
    <h3>个人资料</h3>
    <div class="modal-field">
      <label>头像</label>
      <div style="display:flex;align-items:center;gap:12px;">
        <img id="profileAvatarPreview" src="${DEFAULT_AVATAR}" style="width:48px;height:48px;border-radius:50%;object-fit:cover;background:#e2e8f0;" />
        <button class="btn-ghost" onclick="document.getElementById('avatarInput').click()">上传头像</button>
        <input id="avatarInput" type="file" accept="image/*" style="display:none" onchange="onPickAvatar(this)" />
      </div>
    </div>
    <div class="modal-field">
      <label>昵称</label>
      <input id="profileNickInput" maxlength="16" placeholder="输入新昵称" />
    </div>
    <div class="modal-field">
      <label>个人简介</label>
      <textarea id="profileBioInput" rows="2" maxlength="200" placeholder="介绍一下自己..."></textarea>
    </div>
    <div style="display:flex;gap:8px;">
      <div class="modal-field" style="flex:1;">
        <label>性别</label>
        <select id="profileGenderInput">
          <option value="">保密</option>
          <option value="男">男</option>
          <option value="女">女</option>
        </select>
      </div>
      <div class="modal-field" style="flex:1;">
        <label>星座</label>
        <select id="profileZodiacInput">
          <option value="">未设置</option>
          <option value="白羊座">白羊座</option>
          <option value="金牛座">金牛座</option>
          <option value="双子座">双子座</option>
          <option value="巨蟹座">巨蟹座</option>
          <option value="狮子座">狮子座</option>
          <option value="处女座">处女座</option>
          <option value="天秤座">天秤座</option>
          <option value="天蝎座">天蝎座</option>
          <option value="射手座">射手座</option>
          <option value="摩羯座">摩羯座</option>
          <option value="水瓶座">水瓶座</option>
          <option value="双鱼座">双鱼座</option>
        </select>
      </div>
    </div>
    <div style="display:flex;gap:8px;">
      <div class="modal-field" style="flex:1;">
        <label>职业</label>
        <input id="profileOccupationInput" maxlength="30" placeholder="例如：产品经理" />
      </div>
      <div class="modal-field" style="flex:1;">
        <label>地区</label>
        <input id="profileLocationInput" maxlength="30" placeholder="例如：深圳" />
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn-ghost" onclick="closeModal('profileModal')">取消</button>
      <button class="btn-primary" onclick="saveProfile()">保存</button>
    </div>
  </div>
</div>

<!-- 创建群聊 -->
<div class="modal-mask" id="createGroupModal">
  <div class="modal-card">
    <h3>创建企业群聊</h3>
    <div class="modal-field">
      <label>群名称</label>
      <input id="groupNameInput" maxlength="30" placeholder="输入群名称" />
    </div>
    <div class="modal-field">
      <label>选择成员（可多选）</label>
      <div id="groupMemberList" style="max-height:200px;overflow-y:auto;border:1px solid #dbe4f0;border-radius:10px;padding:8px;"></div>
    </div>
    <div class="modal-actions">
      <button class="btn-ghost" onclick="closeModal('createGroupModal')">取消</button>
      <button class="btn-primary" onclick="createGroup()">创建</button>
    </div>
  </div>
</div>

<!-- 好友申请 -->
<div class="modal-mask" id="friendRequestModal">
  <div class="modal-card">
    <h3>好友申请</h3>
    <div id="friendRequestList" style="max-height:280px;overflow-y:auto;"></div>
    <div class="modal-actions">
      <button class="btn-ghost" onclick="closeModal('friendRequestModal')">关闭</button>
    </div>
  </div>
</div>

<!-- 加好友 -->
<div class="modal-mask" id="addFriendModal">
  <div class="modal-card">
    <h3>添加企业好友</h3>
    <div id="addFriendTarget" style="display:flex;align-items:center;gap:10px;margin-bottom:14px;"></div>
    <div class="modal-field">
      <label>验证消息（可选）</label>
      <textarea id="addFriendMessage" rows="2" maxlength="50" placeholder="例如：我是群里的 xxx"></textarea>
    </div>
    <div class="modal-actions">
      <button class="btn-ghost" onclick="closeModal('addFriendModal')">取消</button>
      <button class="btn-primary" onclick="confirmAddFriend()">发送申请</button>
    </div>
  </div>
</div>

<!-- 用户资料卡 -->
<div class="modal-mask" id="userCardModal">
  <div class="modal-card">
    <div class="card-user" id="userCardContent"></div>
    <div class="modal-actions" id="userCardActions" style="justify-content:center;"></div>
  </div>
</div>

<!-- 群聊成员列表 -->
<div class="modal-mask" id="roomMembersModal">
  <div class="modal-card">
    <h3 id="roomMembersTitle">群聊成员</h3>
    <div class="room-member-list" id="roomMemberList"></div>
    <div class="modal-actions">
      <button class="btn-ghost" onclick="closeModal('roomMembersModal')">关闭</button>
    </div>
  </div>
</div>

<!-- 语音通话 -->
<div class="modal-mask" id="callModal">
  <div class="modal-card call-card">
    <div class="call-avatar-wrap">
      <img id="callAvatar" src="${DEFAULT_AVATAR}" />
    </div>
    <h3 id="callPeerName">语音通话</h3>
    <div id="callStatusText" class="call-status">正在呼叫…</div>
    <div id="callTimer" class="call-timer"></div>
    <div class="call-actions">
      <button id="callAcceptBtn" class="call-btn accept" onclick="acceptCall()" style="display:none;">接听</button>
      <button id="callRejectBtn" class="call-btn reject" onclick="rejectCall()">挂断</button>
    </div>
  </div>
</div>

<!-- 管理控制台 -->
<div class="modal-mask" id="adminModal">
  <div class="modal-card" style="width:min(620px,100%);max-height:90vh;">
    <h3>管理控制台</h3>
    <div class="admin-tabs">
      <button class="admin-tab active" data-tab="accounts" onclick="switchAdminTab('accounts')">账户管理</button>
      <button class="admin-tab" data-tab="codes" onclick="switchAdminTab('codes')">验证码</button>
      <button class="admin-tab" data-tab="clear" onclick="switchAdminTab('clear')">数据清理</button>
      <button class="admin-tab" data-tab="settings" onclick="switchAdminTab('settings')">系统设置</button>
    </div>
    <div class="admin-body" id="adminBody"></div>
    <div class="modal-actions">
      <button class="btn-ghost" onclick="closeModal('adminModal')">关闭</button>
    </div>
  </div>
</div>

<!-- 消息操作菜单 -->
<div id="msgContextMenu">
  <button onclick="menuAction('reply')">引用</button>
  <button onclick="menuAction('copy')">复制</button>
  <button id="menuRecallBtn" class="danger" onclick="menuAction('recall')">撤回</button>
</div>

<div class="toast" id="toast"></div>

<script>
let currentUser = null;
let currentRoomId = "lobby";
let appState = null;
let pollTimer = null;
let lastMsgSig = "";
let emojiOpen = false;
let pendingAvatarUrl = null;
let sideMode = "messages";
let addFriendTargetId = null;
let replyTarget = null;
let menuTargetMsgId = null;
let pendingFirstUnread = null;
let lastRenderedMsgCount = 0;
let chatSearchQuery = "";
let lastTypingSent = 0;

// 语音录制
let voiceRecorder = null;
let voiceChunks = [];
let voiceStartTs = 0;
let voiceTimer = null;
let voiceStream = null;

// 通话
let callState = {
  active: false,
  callId: null,
  pc: null,
  localStream: null,
  remoteAudio: null,
  isCaller: false,
  peerId: null,
  peerName: "",
  peerAvatar: "",
  status: "idle",
  timer: null,
  startTime: 0,
  incoming: null,
  handledCallId: null
};

let adminState = null;
let adminTab = "accounts";

function showToast(text) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.style.display = "block";
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(function () { el.style.display = "none"; }, 2200);
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function closeModal(id) {
  document.getElementById(id).classList.remove("show");
}

function formatTs(ts, fallback) {
  const num = Number(ts);
  if (!num) return fallback || "";
  const d = new Date(num);
  if (Number.isNaN(d.getTime())) return fallback || "";
  const pad = function (n) { return String(n).padStart(2, "0"); };
  const now = new Date();
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return hm;
  const y = new Date(now.getTime() - 86400000);
  const yesterday =
    d.getFullYear() === y.getFullYear() &&
    d.getMonth() === y.getMonth() &&
    d.getDate() === y.getDate();
  if (yesterday) return "昨天 " + hm;
  return (d.getMonth() + 1) + "/" + d.getDate() + " " + hm;
}

function formatMessageTime(m) {
  return formatTs(m.ts, m.time);
}

function makeDmRoomIdFront(a, b) {
  return "dm__" + [a, b].sort().join("__");
}

function parseDmOtherIdFront(roomId, uid) {
  if (!roomId || !roomId.startsWith("dm__")) return null;
  const rest = roomId.slice(4);
  const parts = rest.split("__");
  if (parts.length < 2) return null;
  if (parts[0] === uid) return parts[1];
  if (parts[1] === uid) return parts[0];
  return parts[1];
}

function compressImageFile(file, maxSize, quality) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onload = function () {
      const img = new Image();
      img.onload = function () {
        let w = img.width, h = img.height;
        if (w > maxSize || h > maxSize) {
          if (w > h) { h = Math.round(h * maxSize / w); w = maxSize; }
          else { w = Math.round(w * maxSize / h); h = maxSize; }
        }
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        canvas.toBlob(function (blob) {
          if (!blob) return reject(new Error("compress failed"));
          resolve(new File([blob], "image.jpg", { type: "image/jpeg" }));
        }, "image/jpeg", quality || 0.82);
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function humanFileSize(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + " " + units[i];
}

async function submitAuth() {
  const nickname = document.getElementById("authNickname").value.trim();
  const code = document.getElementById("authCode").value.trim();
  const errEl = document.getElementById("authErr");
  errEl.textContent = "";
  if (!nickname) { errEl.textContent = "请输入企业成员昵称"; return; }
  if (!code) { errEl.textContent = "请输入验证码"; return; }

  try {
    const res = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nickname: nickname, code: code })
    });
    const data = await res.json();
    if (!res.ok) { errEl.textContent = data.error || "登录失败"; return; }
    currentUser = data.user;
    localStorage.setItem("qq_enterprise_user_v7", JSON.stringify({ uid: currentUser.id, nickname: currentUser.nickname }));
    enterApp(data.state);
  } catch (e) { errEl.textContent = "网络异常：" + e.message; }
}

function enterApp(initialState) {
  document.getElementById("authScreen").style.display = "none";
  document.getElementById("appScreen").classList.add("active");
  appState = initialState;
  currentRoomId = "lobby";
  sideMode = "messages";
  document.body.classList.remove("chat-open");
  updateMeUI();
  switchSideMode("messages");
  renderState(true);
  clearInterval(pollTimer);
  pollTimer = setInterval(function () { pollNow(false); }, 1200);
  setupDropZone();
}

async function pollNow(force) {
  if (!currentUser) return;
  try {
    const res = await fetch("/api/state?uid=" + encodeURIComponent(currentUser.id) + "&roomId=" + encodeURIComponent(currentRoomId));
    if (res.status === 401) { logout(); return; }
    if (!res.ok) return;
    const data = await res.json();
    appState = data;
    if (data.me) { currentUser = data.me; updateMeUI(); }
    renderState(!!force);
  } catch (e) {}
}

function updateMeUI() {
  if (!currentUser) return;
  const avatarUrl = currentUser.avatarUrl || "${DEFAULT_AVATAR}";
  document.getElementById("myAvatar").src = avatarUrl;
  document.getElementById("meCardAvatar").src = avatarUrl;
  document.getElementById("meCardName").textContent = currentUser.nickname;
  document.getElementById("meCardQQ").textContent = "QQ " + currentUser.qq;
  document.getElementById("navSettings").style.display = currentUser.isAdmin ? "flex" : "none";
}

function switchSideMode(mode) {
  sideMode = mode;
  document.getElementById("tabMessages").classList.toggle("active", mode === "messages");
  document.getElementById("tabContacts").classList.toggle("active", mode === "contacts");
  document.getElementById("navMessages").classList.toggle("active", mode === "messages");
  document.getElementById("navContacts").classList.toggle("active", mode === "contacts");
  if (window.innerWidth <= 820) {
    document.body.classList.remove("chat-open");
  }
  renderSide();
}

function backToList() {
  document.body.classList.remove("chat-open");
}

function renderState(forceScroll) {
  if (!appState) return;
  renderSide();
  renderChatHeader();
  renderMessages(forceScroll);
  renderUnreadBanner();
  renderTypingIndicator();
  handleCallState(appState.call);

  const reqs = appState.friendRequests || [];
  const badge = document.getElementById("reqBadge");
  if (reqs.length > 0) {
    badge.style.display = "flex";
    badge.textContent = String(reqs.length);
  } else {
    badge.style.display = "none";
  }

  if (document.getElementById("roomMembersModal").classList.contains("show")) {
    renderRoomMembersModalContent();
  }
}

function renderUnreadBanner() {
  const banner = document.getElementById("unreadBanner");
  if (!appState) { banner.classList.remove("show"); return; }
  if (appState.currentRoomUnread > 0 && appState.currentRoomFirstUnreadId) {
    pendingFirstUnread = appState.currentRoomFirstUnreadId;
    banner.textContent = appState.currentRoomUnread + " 条未读，点击跳转";
    banner.classList.add("show");
  } else {
    banner.classList.remove("show");
  }
}

function jumpToFirstUnread() {
  if (!pendingFirstUnread) { document.getElementById("unreadBanner").classList.remove("show"); return; }
  const el = document.querySelector('[data-msg-id="' + pendingFirstUnread + '"]');
  if (el) {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.style.transition = "background 0.4s";
    el.style.background = "#fff3c4";
    setTimeout(function () { el.style.background = ""; }, 1800);
  }
  document.getElementById("unreadBanner").classList.remove("show");
  pendingFirstUnread = null;
}

function renderTypingIndicator() {
  const el = document.getElementById("typingIndicator");
  const typing = (appState && appState.typingUsers) || [];
  if (typing.length) {
    el.textContent = typing.map(function (t) { return t.nickname; }).join("、") + " 正在输入…";
    el.classList.add("show");
  } else {
    el.classList.remove("show");
  }
}

function renderSide() {
  if (!appState) return;
  const kw = (document.getElementById("searchInput").value || "").toLowerCase();

  document.getElementById("messagesView").style.display = sideMode === "messages" ? "block" : "none";
  document.getElementById("contactsView").style.display = sideMode === "contacts" ? "block" : "none";

  if (sideMode === "messages") renderConversations(kw);
  else renderContacts(kw);
}

function renderConversations(kw) {
  const convList = document.getElementById("convList");
  convList.innerHTML = "";
  const unread = appState.unread || {};
  (appState.conversations || []).filter(function (c) {
    return (c.name + " " + (c.subtitle || "") + " " + c.id).toLowerCase().indexOf(kw) >= 0;
  }).forEach(function (c) {
    const item = document.createElement("div");
    item.className = "conv-item" + (c.id === currentRoomId ? " active" : "");
    item.onclick = function () { switchRoom(c.id); };

    const wrap = document.createElement("div");
    wrap.className = "avatar-wrap";
    const img = document.createElement("img");
    img.className = "avatar-sm";
    img.src = c.avatarUrl || "${DEFAULT_AVATAR}";
    wrap.appendChild(img);
    if (c.type === "private") {
      const dot = document.createElement("span");
      dot.className = "status-dot" + (c.online ? "" : " off");
      wrap.appendChild(dot);
    }

    const main = document.createElement("div");
    main.className = "conv-main";
    const top = document.createElement("div");
    top.className = "conv-top";
    const name = document.createElement("div");
    name.className = "conv-name";
    name.textContent = c.name;
    const time = document.createElement("div");
    time.className = "conv-time";
    time.textContent = c.lastMessage ? formatTs(c.lastMessage.ts, c.lastMessage.time) : "";
    top.appendChild(name);
    top.appendChild(time);

    const previewRow = document.createElement("div");
    previewRow.style.cssText = "display:flex;align-items:center;gap:6px;";
    const preview = document.createElement("div");
    preview.className = "conv-preview";
    preview.style.flex = "1";
    preview.textContent = c.lastMessage ? c.lastMessage.senderName + ": " + c.lastMessage.content : (c.subtitle || "");
    previewRow.appendChild(preview);

    const cnt = unread[c.id] || 0;
    if (cnt > 0) {
      const badge = document.createElement("span");
      badge.className = "conv-unread";
      badge.textContent = cnt > 99 ? "99+" : String(cnt);
      previewRow.appendChild(badge);
    }

    main.appendChild(top);
    main.appendChild(previewRow);
    item.appendChild(wrap);
    item.appendChild(main);
    convList.appendChild(item);
  });
}

function createUserRow(u, opts) {
  const isSelf = currentUser && u.id === currentUser.id;
  const div = document.createElement("div");
  div.className = "member-item";
  div.onclick = function () {
    if (opts && opts.onClick) opts.onClick(u);
  };

  const wrap = document.createElement("div");
  wrap.className = "avatar-wrap";
  const img = document.createElement("img");
  img.className = "avatar-sm";
  img.src = u.avatarUrl || "${DEFAULT_AVATAR}";
  wrap.appendChild(img);
  const dot = document.createElement("span");
  dot.className = "status-dot" + (u.online ? "" : " off");
  wrap.appendChild(dot);

  const info = document.createElement("div");
  info.className = "conv-main";
  info.innerHTML =
    '<div class="conv-name">' + escapeHtml(u.nickname) +
    (u.isAdmin ? ' <span style="color:#d97706;font-size:10px;">管理员</span>' : '') +
    (isSelf ? ' <span style="color:var(--brand);font-size:11px;">(我)</span>' : '') +
    '</div><div class="conv-preview">QQ ' + escapeHtml(u.qq) + ' · ' + (u.online ? '在线' : '离线') + '</div>';

  div.appendChild(wrap);
  div.appendChild(info);

  if (!isSelf && opts && opts.actions) {
    opts.actions.forEach(function (a) {
      const btn = document.createElement("button");
      btn.className = a.className || "mini-btn";
      btn.textContent = a.text;
      btn.onclick = function (e) {
        e.stopPropagation();
        a.onClick(u);
      };
      div.appendChild(btn);
    });
  }
  return div;
}

function renderContacts(kw) {
  const users = (appState.users || []).filter(function (u) {
    return (u.nickname + " " + u.qq).toLowerCase().indexOf(kw) >= 0;
  });

  const pendingBlock = document.getElementById("pendingBlock");
  pendingBlock.innerHTML = "";
  const reqs = (appState.friendRequests || []).filter(function (r) {
    return (r.fromNickname + " " + r.fromQQ + " " + (r.message || "")).toLowerCase().indexOf(kw) >= 0;
  });
  if (reqs.length > 0) {
    const title = document.createElement("div");
    title.className = "section-title";
    title.innerHTML = '<span style="color:var(--red);">待处理好友申请 (' + reqs.length + ')</span>';
    pendingBlock.appendChild(title);

    reqs.forEach(function (r) {
      const div = document.createElement("div");
      div.className = "member-item";
      div.innerHTML =
        '<img class="avatar-sm" src="' + escapeHtml(r.fromAvatar) + '" />' +
        '<div class="conv-main">' +
        '<div class="conv-name">' + escapeHtml(r.fromNickname) + '</div>' +
        '<div class="conv-preview">' + (r.message ? escapeHtml(r.message) : '请求添加你为好友') + '</div>' +
        '</div>';
      const acceptBtn = document.createElement("button");
      acceptBtn.className = "mini-btn";
      acceptBtn.textContent = "同意";
      acceptBtn.onclick = function (e) { e.stopPropagation(); handleFriendRequest(r.requestId, "accept"); };
      const rejectBtn = document.createElement("button");
      rejectBtn.className = "mini-btn gray";
      rejectBtn.textContent = "拒绝";
      rejectBtn.onclick = function (e) { e.stopPropagation(); handleFriendRequest(r.requestId, "reject"); };
      div.appendChild(acceptBtn);
      div.appendChild(rejectBtn);
      pendingBlock.appendChild(div);
    });
  }

  const friends = users.filter(function (u) {
    return currentUser && u.id !== currentUser.id && u.isFriend;
  });
  document.getElementById("friendCount").textContent = friends.length + " 人";
  const friendList = document.getElementById("friendList");
  friendList.innerHTML = "";
  if (!friends.length) {
    friendList.innerHTML = '<div style="font-size:12px;color:#94a3b8;padding:6px 10px;">暂无好友，可在下方企业成员中添加</div>';
  } else {
    friends.forEach(function (f) {
      const row = createUserRow(f, {
        onClick: function (u) { openUserCard(u.id); },
        actions: [{ text: "私聊", onClick: function (u) { openPrivateChat(u.id); } }]
      });
      friendList.appendChild(row);
    });
  }

  const strangers = users.filter(function (u) {
    return currentUser && u.id !== currentUser.id && !u.isFriend;
  });
  const strangerList = document.getElementById("strangerList");
  strangerList.innerHTML = "";
  if (!strangers.length) {
    strangerList.innerHTML = '<div style="font-size:12px;color:#94a3b8;padding:6px 10px;">暂无其他成员</div>';
  } else {
    strangers.forEach(function (s) {
      const row = createUserRow(s, {
        onClick: function (u) {
          if (u.requestSent) showToast("已发送申请，等待对方同意");
          else openAddFriendModal(u.id);
        },
        actions: [
          s.requestSent
            ? { text: "已申请", className: "mini-btn gray", onClick: function () {} }
            : { text: "+ 好友", onClick: function (u) { openAddFriendModal(u.id); } }
        ]
      });
      strangerList.appendChild(row);
    });
  }
}

function renderChatHeader() {
  if (!appState || !appState.currentRoom) return;
  document.getElementById("chatTitle").textContent = appState.currentRoom.name;
  document.getElementById("chatSub").textContent = appState.currentRoom.subtitle;
  const callBtn = document.getElementById("callBtn");
  callBtn.style.display = appState.currentRoom.type === "private" ? "flex" : "none";
}

function getReadInfo(m) {
  if (!appState || !currentUser || m.senderId !== currentUser.id || m.recalled) return null;
  const room = appState.currentRoom;
  const reads = appState.roomReads || {};
  const members = (appState.roomMembers || []).filter(function (u) { return u.id !== currentUser.id; });
  if (!members.length) return null;
  if (room && room.type === "private") {
    const other = members[0];
    const otherRead = reads[other.id] || 0;
    return otherRead >= m.id ? "已读" : "未读";
  } else {
    let count = 0;
    members.forEach(function (u) { if ((reads[u.id] || 0) >= m.id) count++; });
    if (count === 0) return "未读";
    if (count === members.length) return "全部已读";
    return count + "人已读";
  }
}

function buildVoiceBubble(container, m) {
  const wrap = document.createElement("div");
  wrap.className = "voice-msg";
  const btn = document.createElement("button");
  btn.className = "voice-play-btn";
  btn.style.cssText = "width:28px;height:28px;border-radius:50%;border:none;background:rgba(255,255,255,0.25);color:inherit;cursor:pointer;font-size:12px;";
  btn.textContent = "▶";
  const dur = document.createElement("span");
  dur.className = "voice-dur";
  dur.textContent = ((m.voiceInfo && m.voiceInfo.duration) || 1) + '"';
  const audio = document.createElement("audio");
  audio.src = m.content;
  audio.preload = "none";
  audio.style.display = "none";
  btn.onclick = function () {
    if (audio.paused) { audio.play(); btn.textContent = "⏸"; }
    else { audio.pause(); btn.textContent = "▶"; }
  };
  audio.onended = function () { btn.textContent = "▶"; };
  wrap.appendChild(btn);
  wrap.appendChild(dur);
  wrap.appendChild(audio);
  container.appendChild(wrap);
}

function buildFileBubble(container, m) {
  const a = document.createElement("a");
  a.className = "file-msg";
  a.href = m.content;
  a.target = "_blank";
  a.download = (m.fileInfo && m.fileInfo.name) || "file";
  const info = m.fileInfo || {};
  a.innerHTML =
    '<div class="file-icon">📎</div>' +
    '<div class="file-info">' +
    '<div class="file-name">' + escapeHtml(info.name || "文件") + '</div>' +
    '<div class="file-size">' + escapeHtml(humanFileSize(info.size || 0)) + '</div>' +
    '</div>';
  container.appendChild(a);
}

function renderMessages(forceScroll) {
  if (!appState) return;
  const stage = document.getElementById("msgStage");
  const allMsgs = appState.messages || [];
  let msgs = allMsgs;
  if (chatSearchQuery) {
    msgs = allMsgs.filter(function (m) {
      if (m.recalled) return false;
      const contentMatch = m.content && m.content.toLowerCase().indexOf(chatSearchQuery) >= 0;
      const senderMatch = m.senderName && m.senderName.toLowerCase().indexOf(chatSearchQuery) >= 0;
      return contentMatch || senderMatch;
    });
    document.getElementById("chatSearchCount").textContent = msgs.length + " 条匹配";
  } else {
    document.getElementById("chatSearchCount").textContent = "";
  }

  const sig = JSON.stringify(msgs) + "|" + chatSearchQuery;
  if (!forceScroll && sig === lastMsgSig) return;
  lastMsgSig = sig;

  const msgMap = {};
  allMsgs.forEach(function (x) { msgMap[x.id] = x; });

  stage.innerHTML = "";
  msgs.forEach(function (m) {
    if (m.recalled) {
      const rec = document.createElement("div");
      rec.className = "msg-recalled";
      const who = currentUser && m.senderId === currentUser.id ? "你" : (m.senderName || "对方");
      rec.textContent = who + "撤回了一条消息";
      stage.appendChild(rec);
      return;
    }

    const isSelf = currentUser && m.senderId === currentUser.id;
    const row = document.createElement("div");
    row.className = "msg-row" + (isSelf ? " self" : "");
    row.dataset.msgId = String(m.id);

    const img = document.createElement("img");
    img.className = "msg-avatar";
    img.src = m.avatarUrl || "${DEFAULT_AVATAR}";
    if (m.senderId && m.senderId !== "system") {
      img.onclick = function () { openUserCard(m.senderId); };
    }

    const body = document.createElement("div");
    body.className = "msg-body";

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.innerHTML =
      '<span class="msg-sender">' + escapeHtml(m.senderName || "") + '</span>' +
      (m.senderQQ && m.senderQQ !== "10000" ? '<span class="qq-tag">QQ ' + escapeHtml(m.senderQQ) + '</span>' : '') +
      '<span>' + escapeHtml(formatMessageTime(m)) + '</span>';
    const senderSpan = meta.querySelector(".msg-sender");
    if (senderSpan && m.senderId && m.senderId !== "system") {
      senderSpan.onclick = function () { openUserCard(m.senderId); };
    }
    const menuBtn = document.createElement("button");
    menuBtn.className = "msg-menu-btn";
    menuBtn.textContent = "⋯";
    menuBtn.onclick = function (e) {
      e.stopPropagation();
      openMsgMenu(e, m.id);
    };
    meta.appendChild(menuBtn);

    const bubble = document.createElement("div");
    bubble.className = "msg-bubble";

    if (m.reply) {
      const quote = document.createElement("div");
      quote.className = "reply-quote";
      let qText = "";
      const orig = msgMap[m.reply.id];
      if (orig && orig.recalled) {
        qText = "该消息已撤回";
      } else {
        let preview;
        if (m.reply.type === "image") preview = "[图片]";
        else if (m.reply.type === "voice") preview = "[语音]";
        else if (m.reply.type === "file") preview = "[文件]";
        else preview = m.reply.content;
        qText = (m.reply.senderName || "") + "：" + preview;
      }
      quote.textContent = qText;
      bubble.appendChild(quote);
    }

    if (m.type === "image") {
      const image = document.createElement("img");
      image.src = m.content;
      image.onclick = function () { window.open(m.content, "_blank"); };
      bubble.appendChild(image);
    } else if (m.type === "voice") {
      buildVoiceBubble(bubble, m);
    } else if (m.type === "file") {
      buildFileBubble(bubble, m);
    } else {
      const textNode = document.createElement("div");
      textNode.textContent = m.content;
      bubble.appendChild(textNode);
    }

    body.appendChild(meta);
    body.appendChild(bubble);

    const readInfo = getReadInfo(m);
    if (readInfo) {
      const readDiv = document.createElement("div");
      readDiv.className = "msg-read";
      readDiv.textContent = readInfo;
      body.appendChild(readDiv);
    }

    row.appendChild(img);
    row.appendChild(body);
    stage.appendChild(row);
  });

  lastRenderedMsgCount = msgs.length;
  if (forceScroll && !(appState.currentRoomUnread > 0 && !chatSearchQuery)) {
    stage.scrollTop = stage.scrollHeight;
  }
}

function openPrivateChat(friendId) {
  if (!currentUser || !friendId) return;
  const roomId = makeDmRoomIdFront(currentUser.id, friendId);
  switchRoom(roomId);
  switchSideMode("messages");
}

function switchRoom(roomId) {
  currentRoomId = roomId;
  lastMsgSig = "";
  pendingFirstUnread = null;
  chatSearchQuery = "";
  document.getElementById("chatSearchBar").classList.remove("show");
  document.getElementById("chatSearchInput").value = "";
  if (window.innerWidth <= 820) {
    document.body.classList.add("chat-open");
  }
  if (appState && currentUser) {
    if (roomId === "lobby") {
      document.getElementById("chatTitle").textContent = "企业全员群";
      document.getElementById("chatSub").textContent = "加载中...";
    } else if (roomId.startsWith("dm__")) {
      const otherId = parseDmOtherIdFront(roomId, currentUser.id);
      const u = (appState.users || []).find(function (x) { return x.id === otherId; });
      if (u) {
        document.getElementById("chatTitle").textContent = u.nickname;
        document.getElementById("chatSub").textContent = (u.online ? "在线" : "离线") + " · QQ " + u.qq;
      }
    }
    renderSide();
  }
  pollNow(true);
}

// 消息操作菜单
function openMsgMenu(e, msgId) {
  const m = (appState.messages || []).find(function (x) { return x.id === msgId; });
  if (!m || m.recalled) return;
  menuTargetMsgId = msgId;
  const menu = document.getElementById("msgContextMenu");
  const recallBtn = document.getElementById("menuRecallBtn");
  const canRecall = currentUser && m.senderId === currentUser.id && Date.now() - m.ts <= 600000;
  recallBtn.style.display = canRecall ? "block" : "none";

  menu.style.display = "block";
  const rect = e.target.getBoundingClientRect();
  let left = rect.left;
  let top = rect.bottom + 6;
  if (left + 150 > window.innerWidth) left = window.innerWidth - 160;
  if (top + 140 > window.innerHeight) top = rect.top - 130;
  menu.style.left = Math.max(8, left) + "px";
  menu.style.top = Math.max(8, top) + "px";
}

function closeMsgMenu() {
  document.getElementById("msgContextMenu").style.display = "none";
}

function menuAction(action) {
  const m = (appState.messages || []).find(function (x) { return x.id === menuTargetMsgId; });
  closeMsgMenu();
  if (!m) return;

  if (action === "reply") {
    replyTarget = {
      id: m.id,
      senderName: m.senderName,
      content: m.type === "image" ? "[图片]" : (m.type === "voice" ? "[语音]" : (m.type === "file" ? "[文件]" : m.content)),
      type: m.type
    };
    const bar = document.getElementById("replyBar");
    const txt = document.getElementById("replyBarText");
    txt.textContent = "回复 " + m.senderName + "：" + replyTarget.content.slice(0, 60);
    bar.classList.add("show");
    document.getElementById("msgInput").focus();
  } else if (action === "copy") {
    const text = m.type === "image" || m.type === "voice" || m.type === "file" ? m.content : m.content;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () { showToast("已复制"); }).catch(function () { showToast("复制失败"); });
    } else {
      showToast("复制失败");
    }
  } else if (action === "recall") {
    recallMessage(m.id);
  }
}

async function recallMessage(msgId) {
  if (!currentUser) return;
  try {
    const res = await fetch("/api/message/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, roomId: currentRoomId, msgId: msgId })
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "撤回失败"); return; }
    appState = data.state;
    renderState(true);
    showToast("已撤回");
  } catch (e) { showToast("撤回异常"); }
}

function cancelReply() {
  replyTarget = null;
  document.getElementById("replyBar").classList.remove("show");
}

// 成员列表
function openRoomMembersModal() {
  document.getElementById("roomMembersModal").classList.add("show");
  renderRoomMembersModalContent();
}

function renderRoomMembersModalContent() {
  if (!appState) return;
  const members = appState.roomMembers || [];
  const room = appState.currentRoom || {};
  const titleEl = document.getElementById("roomMembersTitle");
  if (room.type === "group") {
    titleEl.textContent = (room.name || "群聊") + " · 成员 (" + members.length + ")";
  } else {
    titleEl.textContent = "会话成员 (" + members.length + ")";
  }

  const list = document.getElementById("roomMemberList");
  list.innerHTML = "";
  if (!members.length) {
    list.innerHTML = '<div style="font-size:13px;color:#7b8799;padding:10px;">暂无成员</div>';
    return;
  }

  const onlineCount = members.filter(function (u) { return u.online; }).length;
  const summary = document.createElement("div");
  summary.style.cssText = "font-size:12px;color:#7b8799;padding:0 0 8px;";
  summary.textContent = "共 " + members.length + " 人 · " + onlineCount + " 人在线";
  list.appendChild(summary);

  members.forEach(function (u) {
    const isSelf = currentUser && u.id === currentUser.id;
    const row = document.createElement("div");
    row.className = "room-member-row";

    const wrap = document.createElement("div");
    wrap.className = "avatar-wrap";
    const img = document.createElement("img");
    img.className = "avatar-sm";
    img.style.width = "36px";
    img.style.height = "36px";
    img.src = u.avatarUrl || "${DEFAULT_AVATAR}";
    wrap.appendChild(img);
    const dot = document.createElement("span");
    dot.className = "status-dot" + (u.online ? "" : " off");
    wrap.appendChild(dot);

    const info = document.createElement("div");
    info.className = "conv-main";
    info.innerHTML =
      '<div class="conv-name">' + escapeHtml(u.nickname) +
      (u.isAdmin ? ' <span style="color:#d97706;font-size:10px;">管理员</span>' : '') +
      (isSelf ? ' <span style="color:var(--brand);font-size:11px;">(我)</span>' : '') +
      '</div><div class="conv-preview">QQ ' + escapeHtml(u.qq) + ' · ' + (u.online ? '在线' : '离线') + '</div>';

    row.appendChild(wrap);
    row.appendChild(info);

    if (!isSelf) {
      const btn = document.createElement("button");
      if (u.isFriend) {
        btn.className = "mini-btn";
        btn.textContent = "私聊";
        btn.onclick = function () {
          closeModal("roomMembersModal");
          openPrivateChat(u.id);
        };
      } else if (u.requestSent) {
        btn.className = "mini-btn gray";
        btn.textContent = "已申请";
      } else {
        btn.className = "mini-btn";
        btn.textContent = "加好友";
        btn.onclick = function () {
          closeModal("roomMembersModal");
          openAddFriendModal(u.id);
        };
      }
      row.appendChild(btn);
    }
    list.appendChild(row);
  });
}

function openAddFriendModal(userId) {
  const u = (appState.users || []).find(function (x) { return x.id === userId; });
  if (!u) return;
  addFriendTargetId = userId;
  document.getElementById("addFriendTarget").innerHTML =
    '<img src="' + escapeHtml(u.avatarUrl || "${DEFAULT_AVATAR}") + '" style="width:44px;height:44px;border-radius:50%;object-fit:cover;" />' +
    '<div><div style="font-size:14px;font-weight:600;">' + escapeHtml(u.nickname) + '</div>' +
    '<div style="font-size:12px;color:#7b8799;">QQ ' + escapeHtml(u.qq) + '</div></div>';
  document.getElementById("addFriendMessage").value = "";
  document.getElementById("addFriendModal").classList.add("show");
  document.getElementById("addFriendMessage").focus();
}

async function confirmAddFriend() {
  if (!currentUser || !addFriendTargetId) return;
  const message = document.getElementById("addFriendMessage").value.trim();
  try {
    const res = await fetch("/api/friend/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, targetId: addFriendTargetId, message: message })
    });
    const data = await res.json();
    closeModal("addFriendModal");
    if (!res.ok) { showToast(data.error || "发送失败"); return; }
    showToast(data.message || "好友申请已发送");
    pollNow(false);
  } catch (e) { showToast("网络异常"); }
}

function openUserCard(userId) {
  if (!currentUser) return;
  if (userId === currentUser.id) { openProfileModal(); return; }
  const u = (appState.users || []).find(function (x) { return x.id === userId; });
  if (!u) return;
  const prof = u.profile || {};

  const content = document.getElementById("userCardContent");
  let tagsHtml = "";
  const tags = [];
  if (prof.gender) tags.push(prof.gender);
  if (prof.zodiac) tags.push(prof.zodiac);
  if (prof.occupation) tags.push(prof.occupation);
  if (prof.location) tags.push(prof.location);
  if (tags.length) {
    tagsHtml = '<div class="card-tags">' + tags.map(function (t) {
      return '<span class="card-tag">' + escapeHtml(t) + '</span>';
    }).join("") + '</div>';
  }

  let bioHtml = "";
  if (prof.bio) {
    bioHtml = '<div class="card-bio">' + escapeHtml(prof.bio) + '</div>';
  }

  content.innerHTML =
    '<img src="' + escapeHtml(u.avatarUrl || "${DEFAULT_AVATAR}") + '" />' +
    '<h3>' + escapeHtml(u.nickname) + '</h3>' +
    '<div class="card-qq">QQ ' + escapeHtml(u.qq) + ' · ' + (u.online ? '在线' : '离线') + '</div>' +
    bioHtml + tagsHtml;

  const actions = document.getElementById("userCardActions");
  actions.innerHTML = "";

  if (u.isFriend) {
    const chatBtn = document.createElement("button");
    chatBtn.className = "btn-primary";
    chatBtn.textContent = "发私聊";
    chatBtn.onclick = function () {
      closeModal("userCardModal");
      openPrivateChat(u.id);
    };
    const callBtn = document.createElement("button");
    callBtn.className = "btn-ghost";
    callBtn.textContent = "语音通话";
    callBtn.onclick = function () {
      closeModal("userCardModal");
      startVoiceCallFor(u.id);
    };
    const delBtn = document.createElement("button");
    delBtn.className = "btn-danger";
    delBtn.textContent = "删除好友";
    delBtn.onclick = function () { deleteFriend(u.id); };
    actions.appendChild(chatBtn);
    actions.appendChild(callBtn);
    actions.appendChild(delBtn);
  } else if (u.requestSent) {
    const tip = document.createElement("button");
    tip.className = "btn-ghost";
    tip.textContent = "已发送好友申请";
    tip.disabled = true;
    actions.appendChild(tip);
  } else {
    const addBtn = document.createElement("button");
    addBtn.className = "btn-primary";
    addBtn.textContent = "添加好友";
    addBtn.onclick = function () {
      closeModal("userCardModal");
      openAddFriendModal(u.id);
    };
    actions.appendChild(addBtn);
  }

  const closeBtn = document.createElement("button");
  closeBtn.className = "btn-ghost";
  closeBtn.textContent = "关闭";
  closeBtn.onclick = function () { closeModal("userCardModal"); };
  actions.appendChild(closeBtn);

  document.getElementById("userCardModal").classList.add("show");
}

async function deleteFriend(targetId) {
  if (!currentUser) return;
  const res = await fetch("/api/friend/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, targetId: targetId })
  });
  const data = await res.json();
  closeModal("userCardModal");
  if (res.ok) {
    showToast("已删除好友");
    if (currentRoomId.startsWith("dm__")) currentRoomId = "lobby";
    pollNow(true);
  } else {
    showToast(data.error || "删除失败");
  }
}

function showFriendRequests() {
  const list = document.getElementById("friendRequestList");
  list.innerHTML = "";
  const reqs = (appState && appState.friendRequests) || [];
  if (!reqs.length) {
    list.innerHTML = '<div style="color:#7b8799;font-size:13px;padding:8px;">暂无好友申请</div>';
  } else {
    reqs.forEach(function (r) {
      const div = document.createElement("div");
      div.style.cssText = "display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #f1f4f9;";
      div.innerHTML =
        '<img src="' + escapeHtml(r.fromAvatar) + '" style="width:40px;height:40px;border-radius:50%;object-fit:cover;" />' +
        '<div style="flex:1;min-width:0;">' +
        '<div style="font-size:13px;font-weight:600;">' + escapeHtml(r.fromNickname) + '</div>' +
        '<div style="font-size:11px;color:#7b8799;">QQ ' + escapeHtml(r.fromQQ) + (r.message ? ' · ' + escapeHtml(r.message) : '') + '</div>' +
        '</div>';
      const acceptBtn = document.createElement("button");
      acceptBtn.className = "btn-primary";
      acceptBtn.textContent = "接受";
      acceptBtn.onclick = function () { handleFriendRequest(r.requestId, "accept"); };
      const rejectBtn = document.createElement("button");
      rejectBtn.className = "btn-ghost";
      rejectBtn.textContent = "拒绝";
      rejectBtn.onclick = function () { handleFriendRequest(r.requestId, "reject"); };
      div.appendChild(acceptBtn);
      div.appendChild(rejectBtn);
      list.appendChild(div);
    });
  }
  document.getElementById("friendRequestModal").classList.add("show");
}

async function handleFriendRequest(requestId, action) {
  await fetch("/api/friend/handle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: requestId, action: action })
  });
  closeModal("friendRequestModal");
  pollNow(true);
  showToast(action === "accept" ? "已添加为好友" : "已拒绝");
}

function openCreateGroupModal() {
  const list = document.getElementById("groupMemberList");
  list.innerHTML = "";
  const others = (appState && appState.users || []).filter(function (u) {
    return currentUser && u.id !== currentUser.id;
  }).sort(function (a, b) {
    if (a.isFriend && !b.isFriend) return -1;
    if (!a.isFriend && b.isFriend) return 1;
    return Number(a.qq) - Number(b.qq);
  });

  if (!others.length) {
    list.innerHTML = '<div style="color:#7b8799;font-size:13px;">暂无其他成员可邀请</div>';
  } else {
    others.forEach(function (f) {
      const label = document.createElement("label");
      label.style.cssText = "display:flex;align-items:center;gap:8px;padding:6px 4px;font-size:13px;cursor:pointer;";
      label.innerHTML =
        '<input type="checkbox" value="' + escapeHtml(f.id) + '" style="width:16px;height:16px;" />' +
        '<img src="' + escapeHtml(f.avatarUrl || "${DEFAULT_AVATAR}") + '" style="width:28px;height:28px;border-radius:50%;object-fit:cover;" />' +
        '<span>' + escapeHtml(f.nickname) + '</span>' +
        '<span style="color:#94a3b8;font-size:11px;margin-left:auto;">QQ ' + escapeHtml(f.qq) + '</span>';
      list.appendChild(label);
    });
  }
  document.getElementById("groupNameInput").value = "";
  document.getElementById("createGroupModal").classList.add("show");
}

async function createGroup() {
  if (!currentUser) return;
  const name = document.getElementById("groupNameInput").value.trim();
  if (!name) { showToast("请输入群名称"); return; }
  const memberIds = [];
  document.querySelectorAll('#groupMemberList input[type="checkbox"]:checked').forEach(function (cb) {
    memberIds.push(cb.value);
  });
  try {
    const res = await fetch("/api/group/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, name: name, memberIds: memberIds })
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "创建失败"); return; }
    closeModal("createGroupModal");
    showToast("群聊已创建");
    if (data.roomId) switchRoom(data.roomId);
    pollNow(true);
  } catch (e) { showToast("网络异常"); }
}

// ---------- 个人资料 ----------
function openProfileModal() {
  if (!currentUser) return;
  pendingAvatarUrl = null;
  document.getElementById("profileAvatarPreview").src = currentUser.avatarUrl || "${DEFAULT_AVATAR}";
  document.getElementById("profileNickInput").value = currentUser.nickname || "";
  const prof = currentUser.profile || {};
  document.getElementById("profileBioInput").value = prof.bio || "";
  document.getElementById("profileGenderInput").value = prof.gender || "";
  document.getElementById("profileZodiacInput").value = prof.zodiac || "";
  document.getElementById("profileOccupationInput").value = prof.occupation || "";
  document.getElementById("profileLocationInput").value = prof.location || "";
  document.getElementById("profileModal").classList.add("show");
}

async function onPickAvatar(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const compressed = await compressImageFile(file, 400, 0.85);
    const form = new FormData();
    form.append("file", compressed, "avatar.jpg");
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "上传失败"); return; }
    pendingAvatarUrl = data.url;
    document.getElementById("profileAvatarPreview").src = data.url;
  } catch (e) { showToast("图片处理失败"); }
  input.value = "";
}

async function saveProfile() {
  if (!currentUser) return;
  const body = {
    uid: currentUser.id,
    nickname: document.getElementById("profileNickInput").value.trim(),
    profile: {
      bio: document.getElementById("profileBioInput").value.trim(),
      gender: document.getElementById("profileGenderInput").value,
      zodiac: document.getElementById("profileZodiacInput").value,
      occupation: document.getElementById("profileOccupationInput").value.trim(),
      location: document.getElementById("profileLocationInput").value.trim()
    }
  };
  if (pendingAvatarUrl) body.avatarUrl = pendingAvatarUrl;
  try {
    const res = await fetch("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "保存失败"); return; }
    currentUser = { ...currentUser, ...data.user };
    if (appState && appState.me) Object.assign(appState.me, data.user);
    updateMeUI();
    closeModal("profileModal");
    showToast("资料已保存");
    pollNow(true);
  } catch (e) { showToast("网络异常"); }
}

function logout() {
  localStorage.removeItem("qq_enterprise_user_v7");
  currentUser = null;
  appState = null;
  clearInterval(pollTimer);
  document.getElementById("appScreen").classList.remove("active");
  document.getElementById("authScreen").style.display = "flex";
  closeModal("adminModal");
  closeModal("callModal");
  if (callState.active) hangupCall();
}

// ---------- 输入 / 表情 / 发送 ----------
function onInputKeydown(e) {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
}

function onInputTyping() {
  if (!currentUser) return;
  const now = Date.now();
  if (now - lastTypingSent < 2500) return;
  const text = document.getElementById("msgInput").value;
  if (!text.trim()) return;
  lastTypingSent = now;
  fetch("/api/typing", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, roomId: currentRoomId })
  }).catch(function () {});
}

function toggleEmoji() {
  emojiOpen = !emojiOpen;
  document.getElementById("emojiPop").classList.toggle("show", emojiOpen);
}

function insertEmoji(emoji) {
  const input = document.getElementById("msgInput");
  input.value += emoji;
  input.focus();
  emojiOpen = false;
  document.getElementById("emojiPop").classList.remove("show");
}

async function sendMessageCore(type, content, reply, extra) {
  if (!currentUser) return;
  const body = {
    uid: currentUser.id,
    roomId: currentRoomId,
    type: type || "text",
    content: content,
    reply: reply || null
  };
  if (extra) Object.assign(body, extra);
  try {
    const res = await fetch("/api/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "发送失败"); return false; }
    appState = data.state;
    renderState(true);
    return true;
  } catch (e) { showToast("网络异常"); return false; }
}

async function sendMessage() {
  const input = document.getElementById("msgInput");
  const text = input.value.trim();
  if (!text) return;
  const ok = await sendMessageCore("text", text, replyTarget);
  if (ok) {
    input.value = "";
    cancelReply();
  }
}

// ---------- 图片/文件 ----------
async function onPickFile(input) {
  const files = input.files;
  if (!files || !files.length) return;
  for (const file of files) {
    await uploadAndSendFile(file);
  }
  input.value = "";
}

async function uploadAndSendFile(file) {
  try {
    if (file.type.startsWith("image/")) {
      const compressed = await compressImageFile(file, 1600, 0.85);
      const form = new FormData();
      form.append("file", compressed, "image.jpg");
      const res = await fetch("/api/upload", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) { showToast(data.error || "上传失败"); return; }
      await sendMessageCore("image", data.url);
    } else {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/upload", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) { showToast(data.error || "上传失败"); return; }
      await sendMessageCore("file", data.url, null, {
        fileInfo: { name: file.name, size: file.size, type: file.type }
      });
    }
  } catch (e) { showToast("文件上传失败"); }
}

function setupDropZone() {
  const stage = document.getElementById("msgStage");
  stage.addEventListener("dragover", function (e) {
    e.preventDefault();
    stage.classList.add("drag-over");
  });
  stage.addEventListener("dragleave", function (e) {
    stage.classList.remove("drag-over");
  });
  stage.addEventListener("drop", async function (e) {
    e.preventDefault();
    stage.classList.remove("drag-over");
    const files = e.dataTransfer.files;
    if (!files || !files.length) return;
    for (const file of files) {
      await uploadAndSendFile(file);
    }
  });
}

// ---------- 语音录制 ----------
async function toggleVoiceRecord() {
  if (voiceRecorder && voiceRecorder.state === "recording") {
    stopRecording(true);
    return;
  }
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    showToast("当前浏览器不支持语音录制");
    return;
  }
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    voiceRecorder = new MediaRecorder(voiceStream);
    voiceChunks = [];
    voiceRecorder.ondataavailable = function (e) { if (e.data && e.data.size > 0) voiceChunks.push(e.data); };
    voiceRecorder.onstop = async function () {
      const mime = voiceRecorder.mimeType || "audio/webm";
      const blob = new Blob(voiceChunks, { type: mime });
      const duration = Math.max(1, Math.round((Date.now() - voiceStartTs) / 1000));
      try { voiceStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      voiceStream = null;
      document.getElementById("voiceRecordingBar").classList.remove("show");
      document.getElementById("voiceBtn").classList.remove("recording");
      clearInterval(voiceTimer);
      if (blob.size > 0 && duration >= 1) {
        const form = new FormData();
        form.append("file", blob, "voice.webm");
        const res = await fetch("/api/upload", { method: "POST", body: form });
        const data = await res.json();
        if (data.url) {
          await sendMessageCore("voice", data.url, null, { voiceInfo: { duration: duration } });
        } else {
          showToast("语音上传失败");
        }
      }
    };
    voiceRecorder.start();
    voiceStartTs = Date.now();
    document.getElementById("voiceRecordingBar").classList.add("show");
    document.getElementById("voiceBtn").classList.add("recording");
    updateVoiceTime();
    clearInterval(voiceTimer);
    voiceTimer = setInterval(updateVoiceTime, 500);
  } catch (e) {
    showToast("无法访问麦克风：" + e.message);
  }
}

function updateVoiceTime() {
  const sec = Math.max(0, Math.round((Date.now() - voiceStartTs) / 1000));
  const mm = String(Math.floor(sec / 60));
  const ss = String(sec % 60).padStart(2, "0");
  document.getElementById("voiceRecTime").textContent = mm + ":" + ss;
}

function stopRecording(send) {
  if (voiceRecorder && voiceRecorder.state === "recording") {
    if (!send) {
      voiceChunks = [];
      voiceRecorder.onstop = function () {
        try { voiceStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
        voiceStream = null;
        document.getElementById("voiceRecordingBar").classList.remove("show");
        document.getElementById("voiceBtn").classList.remove("recording");
        clearInterval(voiceTimer);
      };
      voiceRecorder.stop();
    } else {
      voiceRecorder.stop();
    }
  }
}

// ---------- 聊天记录搜索 ----------
function toggleChatSearch() {
  const bar = document.getElementById("chatSearchBar");
  bar.classList.toggle("show");
  if (bar.classList.contains("show")) {
    document.getElementById("chatSearchInput").focus();
  } else {
    chatSearchQuery = "";
    document.getElementById("chatSearchInput").value = "";
    renderMessages(true);
  }
}

function onChatSearchInput() {
  chatSearchQuery = (document.getElementById("chatSearchInput").value || "").trim().toLowerCase();
  lastMsgSig = "";
  renderMessages(true);
}

// ---------- 语音通话 ----------
function resetCallState() {
  if (callState.pc) {
    try { callState.pc.close(); } catch (e) {}
    callState.pc = null;
  }
  if (callState.localStream) {
    try { callState.localStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    callState.localStream = null;
  }
  if (callState.remoteAudio) {
    try { callState.remoteAudio.pause(); } catch (e) {}
    callState.remoteAudio.srcObject = null;
    callState.remoteAudio = null;
  }
  clearInterval(callState.timer);
  callState.active = false;
  callState.callId = null;
  callState.isCaller = false;
  callState.peerId = null;
  callState.status = "idle";
  callState.startTime = 0;
  callState.incoming = null;
  callState.handledCallId = null;
  closeModal("callModal");
}

function showIncomingCall(call) {
  if (callState.handledCallId === call.id) return;
  callState.handledCallId = call.id;
  callState.incoming = call;
  document.getElementById("callAvatar").src = call.fromAvatar || "${DEFAULT_AVATAR}";
  document.getElementById("callPeerName").textContent = call.fromName;
  document.getElementById("callStatusText").textContent = "邀请你语音通话…";
  document.getElementById("callTimer").textContent = "";
  document.getElementById("callAcceptBtn").style.display = "inline-block";
  document.getElementById("callRejectBtn").textContent = "拒绝";
  document.getElementById("callRejectBtn").onclick = rejectCall;
  document.getElementById("callModal").classList.add("show");
}

function showOutgoingCall(call) {
  if (callState.active) return;
  callState.callId = call.id;
  callState.isCaller = true;
  callState.peerId = call.toId;
  callState.peerName = call.toName;
  callState.peerAvatar = call.toAvatar;
  callState.status = "ringing";
  document.getElementById("callAvatar").src = call.toAvatar || "${DEFAULT_AVATAR}";
  document.getElementById("callPeerName").textContent = call.toName;
  document.getElementById("callStatusText").textContent = "正在呼叫…";
  document.getElementById("callTimer").textContent = "";
  document.getElementById("callAcceptBtn").style.display = "none";
  document.getElementById("callRejectBtn").textContent = "取消";
  document.getElementById("callRejectBtn").onclick = rejectCall;
  document.getElementById("callModal").classList.add("show");
}

function showActiveCall(call) {
  if (callState.active && callState.callId === call.id) return;
  callState.active = true;
  callState.callId = call.id;
  callState.isCaller = call.isCaller;
  callState.peerId = call.isCaller ? call.toId : call.fromId;
  callState.peerName = call.isCaller ? call.toName : call.fromName;
  callState.peerAvatar = call.isCaller ? call.toAvatar : call.fromAvatar;
  callState.status = "active";
  callState.startTime = call.answeredAt || Date.now();
  document.getElementById("callAvatar").src = callState.peerAvatar || "${DEFAULT_AVATAR}";
  document.getElementById("callPeerName").textContent = callState.peerName;
  document.getElementById("callStatusText").textContent = "通话中";
  document.getElementById("callAcceptBtn").style.display = "none";
  document.getElementById("callRejectBtn").textContent = "挂断";
  document.getElementById("callRejectBtn").onclick = hangupCall;
  document.getElementById("callModal").classList.add("show");
  clearInterval(callState.timer);
  callState.timer = setInterval(updateCallTimer, 500);
  updateCallTimer();
}

function updateCallTimer() {
  if (!callState.startTime) return;
  const sec = Math.max(0, Math.floor((Date.now() - callState.startTime) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  document.getElementById("callTimer").textContent = mm + ":" + ss;
}

async function startVoiceCall() {
  if (!appState || !appState.currentRoom || appState.currentRoom.type !== "private") return;
  const targetId = appState.currentRoom.targetUserId;
  if (targetId) await startVoiceCallFor(targetId);
}

async function startVoiceCallFor(targetId) {
  if (!currentUser) return;
  try {
    const res = await fetch("/api/call/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, targetId: targetId, type: "voice" })
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "无法发起通话"); return; }
    callState.callId = data.callId;
    pollNow(false);
  } catch (e) { showToast("网络异常"); }
}

async function acceptCall() {
  if (!callState.incoming) return;
  const call = callState.incoming;
  try {
    const res = await fetch("/api/call/answer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, callId: call.id })
    });
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "接听失败"); return; }
    callState.active = true;
    callState.callId = call.id;
    callState.isCaller = false;
    callState.peerId = call.fromId;
    callState.peerName = call.fromName;
    callState.peerAvatar = call.fromAvatar;
    callState.status = "active";
    callState.startTime = Date.now();
    callState.incoming = null;
    await setupPeerConnection();
    showActiveCall({
      id: call.id,
      fromId: call.fromId,
      toId: currentUser.id,
      fromName: call.fromName,
      fromAvatar: call.fromAvatar,
      toName: currentUser.nickname,
      toAvatar: currentUser.avatarUrl,
      status: "active",
      answeredAt: Date.now(),
      isCaller: false
    });
  } catch (e) { showToast("接听异常"); }
}

async function rejectCall() {
  if (!callState.callId && callState.incoming) {
    const c = callState.incoming;
    try {
      await fetch("/api/call/end", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid: currentUser.id, callId: c.id })
      });
    } catch (e) {}
    resetCallState();
    showToast("已拒绝");
    return;
  }
  if (callState.callId) {
    await fetch("/api/call/end", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, callId: callState.callId })
    }).catch(function () {});
    resetCallState();
    showToast("通话已结束");
  } else {
    resetCallState();
  }
}

async function hangupCall() {
  if (!callState.callId) { resetCallState(); return; }
  try {
    await fetch("/api/call/end", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: currentUser.id, callId: callState.callId })
    });
  } catch (e) {}
  resetCallState();
}

async function setupPeerConnection() {
  if (callState.pc) return;
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
  });
  callState.pc = pc;
  pc.onicecandidate = function (e) {
    if (e.candidate) {
      sendCallSignal({ type: "ice", candidate: e.candidate });
    }
  };
  pc.ontrack = function (e) {
    if (!callState.remoteAudio) {
      callState.remoteAudio = new Audio();
      callState.remoteAudio.autoplay = true;
    }
    callState.remoteAudio.srcObject = e.streams[0];
    callState.remoteAudio.play().catch(function () {});
  };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    callState.localStream = stream;
    stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
  } catch (e) {
    showToast("无法访问麦克风：" + e.message);
    throw e;
  }
}

async function sendCallSignal(data) {
  if (!callState.callId || !currentUser) return;
  await fetch("/api/call/signal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, callId: callState.callId, data: data })
  }).catch(function () {});
}

async function processCallSignals(signals) {
  for (const s of signals) {
    const d = s.data || {};
    if (d.type === "answered") {
      if (callState.isCaller && !callState.pc) {
        try {
          await setupPeerConnection();
          const offer = await callState.pc.createOffer();
          await callState.pc.setLocalDescription(offer);
          await sendCallSignal({ type: "offer", sdp: offer });
        } catch (e) { showToast("建立通话失败"); }
      }
    } else if (d.type === "offer") {
      try {
        if (!callState.pc) await setupPeerConnection();
        await callState.pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
        const answer = await callState.pc.createAnswer();
        await callState.pc.setLocalDescription(answer);
        await sendCallSignal({ type: "answer", sdp: answer });
      } catch (e) { showToast("建立通话失败"); }
    } else if (d.type === "answer") {
      try {
        if (callState.pc) await callState.pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
      } catch (e) {}
    } else if (d.type === "ice") {
      try {
        if (callState.pc) await callState.pc.addIceCandidate(new RTCIceCandidate(d.candidate));
      } catch (e) {}
    } else if (d.type === "ended") {
      resetCallState();
      showToast("通话已结束");
    } else if (d.type === "timeout") {
      resetCallState();
      showToast("对方未接听");
    }
  }
}

function handleCallState(call) {
  if (!call) {
    if (callState.active) resetCallState();
    if (callState.incoming) {
      callState.incoming = null;
      resetCallState();
    }
    return;
  }
  if (call.signals && call.signals.length) {
    processCallSignals(call.signals);
  }
  if (call.status === "ringing" && !call.isCaller) {
    showIncomingCall(call);
  } else if (call.status === "ringing" && call.isCaller) {
    showOutgoingCall(call);
  } else if (call.status === "active") {
    showActiveCall(call);
  }
}

// ---------- 管理控制台 ----------
async function openAdminPanel() {
  if (!currentUser || !currentUser.isAdmin) return;
  try {
    const res = await fetch("/api/admin/state?uid=" + encodeURIComponent(currentUser.id));
    const data = await res.json();
    if (!res.ok) { showToast(data.error || "无权限"); return; }
    adminState = data;
    document.getElementById("adminModal").classList.add("show");
    renderAdminPanel();
  } catch (e) { showToast("网络异常"); }
}

function switchAdminTab(tab) {
  adminTab = tab;
  document.querySelectorAll(".admin-tab").forEach(function (b) {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  renderAdminPanel();
}

function renderAdminPanel() {
  const body = document.getElementById("adminBody");
  if (!adminState) return;
  if (adminTab === "accounts") renderAdminAccounts(body);
  else if (adminTab === "codes") renderAdminCodes(body);
  else if (adminTab === "clear") renderAdminClear(body);
  else if (adminTab === "settings") renderAdminSettings(body);
}

function renderAdminAccounts(container) {
  const html = [];
  html.push('<div class="admin-section-title">企业成员 (' + adminState.users.length + ')</div>');
  adminState.users.forEach(function (u) {
    const isMain = String(u.qq) === "10001";
    html.push(
      '<div class="admin-row">' +
      '<img src="' + escapeHtml(u.avatarUrl || "${DEFAULT_AVATAR}") + '" style="width:36px;height:36px;border-radius:50%;object-fit:cover;" />' +
      '<div class="info">' +
      '<div class="name">' + escapeHtml(u.nickname) +
      (u.isAdmin ? ' <span style="color:#d97706;font-size:10px;">管理员</span>' : '') +
      '</div>' +
      '<div class="sub">QQ ' + escapeHtml(u.qq) + ' · ' + (u.online ? '在线' : '离线') + ' · 好友 ' + u.friendCount + ' · 群 ' + u.groupCount + '</div>' +
      '</div>' +
      '<button class="mini-btn" onclick="adminClearUserPrivate(\\'' + escapeHtml(u.id) + '\\')">清空私聊</button>' +
      (isMain ? '' : '<button class="mini-btn danger" onclick="adminRemoveAccount(\\'' + escapeHtml(u.id) + '\\')">删除</button>') +
      (isMain ? '' : '<button class="mini-btn gray" onclick="adminToggleAdmin(\\'' + escapeHtml(u.id) + '\\',' + (!u.isAdmin) + ')">' + (u.isAdmin ? '取消管理' : '设为管理') + '</button>') +
      '</div>'
    );
  });
  const addHtml =
    '<div class="admin-section-title">新增企业账户</div>' +
    '<div class="admin-row" style="flex-wrap:wrap;">' +
    '<input id="adminNewNick" placeholder="新成员昵称" maxlength="16" style="flex:1;min-width:120px;border:1px solid #d8e3f0;border-radius:8px;padding:7px 10px;font-size:13px;" />' +
    '<button class="mini-btn" onclick="adminCreateAccount()">创建账户</button>' +
    '</div>';
  container.innerHTML = addHtml + html.join("");
}

function renderAdminCodes(container) {
  const codes = adminState.codes || {};
  const html = [];
  html.push('<div class="admin-section-title">验证码列表</div>');
  Object.values(codes).forEach(function (c) {
    const now = Date.now();
    let status = "有效";
    if (!c.active) status = "已停用";
    else if (c.expiresAt && now > c.expiresAt) status = "已过期";
    else if (c.maxUses > 0 && c.used >= c.maxUses) status = "已用完";
    const expiresText = c.expiresAt ? ("到期 " + formatTs(c.expiresAt)) : "永不过期";
    const usesText = c.maxUses > 0 ? (c.used + "/" + c.maxUses) : (c.used + "/∞");
    html.push(
      '<div class="admin-row">' +
      '<div class="info">' +
      '<div class="name">' + escapeHtml(c.code) + ' <span style="font-size:10px;color:#64748b;">(' + status + ')</span></div>' +
      '<div class="sub">已用 ' + usesText + ' · ' + expiresText + (c.note ? ' · ' + escapeHtml(c.note) : '') + '</div>' +
      '</div>' +
      (c.code === "1122" ? '' : '<button class="mini-btn danger" onclick="adminRemoveCode(\\'' + escapeHtml(c.code) + '\\')">删除</button>') +
      '</div>'
    );
  });
  const addHtml =
    '<div class="admin-section-title">新增验证码</div>' +
    '<div class="admin-row" style="flex-wrap:wrap;gap:6px;">' +
    '<input id="adminCodeVal" placeholder="验证码" style="flex:1;min-width:100px;border:1px solid #d8e3f0;border-radius:8px;padding:7px 10px;font-size:13px;" />' +
    '<input id="adminCodeUses" placeholder="可用次数(0无限)" style="width:120px;border:1px solid #d8e3f0;border-radius:8px;padding:7px 10px;font-size:13px;" />' +
    '<input id="adminCodeNote" placeholder="备注" style="flex:1;min-width:100px;border:1px solid #d8e3f0;border-radius:8px;padding:7px 10px;font-size:13px;" />' +
    '<button class="mini-btn" onclick="adminAddCode()">添加</button>' +
    '</div>';
  container.innerHTML = html.join("") + addHtml;
}

function renderAdminClear(container) {
  container.innerHTML =
    '<div class="admin-section-title">清空私聊数据</div>' +
    '<div class="admin-row">' +
    '<div class="info"><div class="name">清空所有人的单独聊天记录</div><div class="sub">删除全部好友私聊消息，不影响好友关系</div></div>' +
    '<button class="mini-btn danger" onclick="adminClearAllPrivate()">全部清空</button>' +
    '</div>' +
    '<div class="admin-section-title">清空群聊 / 全员群</div>' +
    '<div class="admin-row">' +
    '<div class="info"><div class="name">清空企业全员群消息</div><div class="sub">仅清空消息记录，保留成员</div></div>' +
    '<button class="mini-btn danger" onclick="adminClearLobby()">清空全员群</button>' +
    '</div>' +
    '<div class="admin-row">' +
    '<div class="info"><div class="name">清空所有群聊消息</div><div class="sub">保留群组和成员</div></div>' +
    '<button class="mini-btn danger" onclick="adminClearAllGroups()">清空所有群聊</button>' +
    '</div>';
}

function renderAdminSettings(container) {
  const maxUsers = (adminState.settings && adminState.settings.maxUsers) || 10;
  container.innerHTML =
    '<div class="admin-section-title">系统设置</div>' +
    '<div class="admin-row">' +
    '<div class="info"><div class="name">最大成员数量</div><div class="sub">当前上限 ' + maxUsers + ' 人</div></div>' +
    '<input id="adminMaxUsers" type="number" min="1" max="1000" value="' + maxUsers + '" style="width:90px;border:1px solid #d8e3f0;border-radius:8px;padding:7px 10px;font-size:13px;" />' +
    '<button class="mini-btn" onclick="adminSaveSettings()">保存</button>' +
    '</div>';
}

async function adminCreateAccount() {
  const nickname = document.getElementById("adminNewNick").value.trim();
  if (!nickname) { showToast("请输入昵称"); return; }
  const res = await fetch("/api/admin/account/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, nickname: nickname })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "创建失败"); return; }
  showToast("账户已创建：QQ " + data.user.qq);
  openAdminPanel();
}

async function adminRemoveAccount(targetId) {
  if (!confirm("确认删除该账户？将同时清理其好友关系和私聊数据。")) return;
  const res = await fetch("/api/admin/account/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, targetId: targetId })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "删除失败"); return; }
  showToast("账户已删除");
  openAdminPanel();
  pollNow(true);
}

async function adminToggleAdmin(targetId, makeAdmin) {
  const res = await fetch("/api/admin/account/setAdmin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, targetId: targetId, isAdmin: makeAdmin })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "操作失败"); return; }
  showToast("已更新管理员权限");
  openAdminPanel();
}

async function adminClearUserPrivate(targetUid) {
  if (!confirm("确认清空该成员的所有私聊记录？")) return;
  const res = await fetch("/api/admin/clear/private", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, targetUid: targetUid })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "清空失败"); return; }
  showToast("已清空 " + data.cleared + " 个私聊会话");
  pollNow(true);
}

async function adminClearAllPrivate() {
  if (!confirm("确认清空所有人的单独聊天数据？该操作不可恢复。")) return;
  const res = await fetch("/api/admin/clear/private", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "清空失败"); return; }
  showToast("已清空 " + data.cleared + " 个私聊会话");
  if (currentRoomId.startsWith("dm__")) currentRoomId = "lobby";
  pollNow(true);
}

async function adminClearLobby() {
  if (!confirm("确认清空企业全员群消息？")) return;
  const res = await fetch("/api/admin/clear/lobby", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "清空失败"); return; }
  showToast("全员群已清空");
  pollNow(true);
}

async function adminClearAllGroups() {
  if (!confirm("确认清空所有群聊消息？")) return;
  const res = await fetch("/api/admin/clear/group", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "清空失败"); return; }
  showToast("所有群聊已清空");
  pollNow(true);
}

async function adminAddCode() {
  const code = document.getElementById("adminCodeVal").value.trim();
  if (!code) { showToast("请输入验证码"); return; }
  const maxUses = Number(document.getElementById("adminCodeUses").value) || 0;
  const note = document.getElementById("adminCodeNote").value.trim();
  const res = await fetch("/api/admin/code/add", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, code: code, maxUses: maxUses, note: note })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "添加失败"); return; }
  showToast("验证码已添加");
  openAdminPanel();
}

async function adminRemoveCode(code) {
  if (!confirm("确认删除验证码 " + code + "？")) return;
  const res = await fetch("/api/admin/code/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, code: code })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "删除失败"); return; }
  showToast("已删除");
  openAdminPanel();
}

async function adminSaveSettings() {
  const maxUsers = Number(document.getElementById("adminMaxUsers").value) || 10;
  const res = await fetch("/api/admin/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uid: currentUser.id, maxUsers: maxUsers })
  });
  const data = await res.json();
  if (!res.ok) { showToast(data.error || "保存失败"); return; }
  showToast("设置已保存");
  openAdminPanel();
}

// ---------- 启动恢复 ----------
(function boot() {
  try {
    const saved = localStorage.getItem("qq_enterprise_user_v7");
    if (saved) {
      const obj = JSON.parse(saved);
      if (obj && obj.uid) {
        fetch("/api/state?uid=" + encodeURIComponent(obj.uid) + "&roomId=lobby")
          .then(function (r) { return r.json(); })
          .then(function (data) {
            if (data && data.me) {
              currentUser = data.me;
              enterApp(data);
            }
          })
          .catch(function () {});
      }
    }
  } catch (e) {}
})();

document.addEventListener("click", function () {
  closeMsgMenu();
  if (emojiOpen) {
    emojiOpen = false;
    document.getElementById("emojiPop").classList.remove("show");
  }
});

// ---- 诊断：把运行时错误显示到登录框下方 ----
window.addEventListener("error", function (ev) {
  try {
    var el = document.getElementById("authErr");
    if (el && !el.textContent) el.textContent = "脚本错误：" + (ev.message || "未知") + (ev.lineno ? " (行 " + ev.lineno + ")" : "");
  } catch (e) {}
});
window.addEventListener("unhandledrejection", function (ev) {
  try {
    var el = document.getElementById("authErr");
    if (el && !el.textContent) { var r = ev.reason; el.textContent = "请求异常：" + ((r && (r.message || r)) || "未知"); }
  } catch (e) {}
});
</script>
</body>
</html>`;
}
