const { v4: uuidv4 } = require('uuid');

// Clean, authentic campus pseudonyms without any emojis
const MANIT_ALIASES = [
  'PMC Regular',
  'Senior',
  'Sec C Boy',
  'Hostel 7 wali behen',
  'Nescafe chalein',
  'Library Night Owl',
  'Laddoo',
  'Papa ko pari',
  'The coding paglu',
  'Top N Town',
  'Apki Dost',
  'Cricketer',
  'Virat Kohli',
  'PMC Walker',
  'Wanderer',
  'Hostel ka chora',
  'Hariyanvi',
  'Architecture wala',
  'Khiladi',
  'Mommy boy'
];

const LAST_PARTNER_COOLDOWN_MS = 10 * 1000;
const LAST_PARTNER_RETRY_MS = 3 * 1000;
const MAX_CHAT_TEXT_LENGTH = 2000;
const MAX_CHAT_IMAGE_LENGTH = 4.5 * 1024 * 1024;
const CHAT_IMAGE_PATTERN = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i;

function getRandomAlias(exclude = null) {
  const choices = MANIT_ALIASES.filter(a => a !== exclude);
  return choices[Math.floor(Math.random() * choices.length)];
}

function sanitizeReplyTo(replyTo) {
  if (!replyTo || typeof replyTo !== 'object') return null;
  const id = typeof replyTo.id === 'string' ? replyTo.id.trim().slice(0, 100) : '';
  if (!id) return null;
  const senderAlias = typeof replyTo.senderAlias === 'string'
    ? replyTo.senderAlias.trim().slice(0, 80)
    : '';
  const preview = typeof replyTo.preview === 'string'
    ? replyTo.preview.trim().slice(0, 300)
    : '';
  return {
    id,
    senderAlias: senderAlias || 'Student',
    preview: preview || 'Message'
  };
}

class Matchmaker {
  constructor(io) {
    this.io = io;
    this.waitingQueue = []; // array of { socket, gender, alias, enteredAt }
    this.userRooms = new Map(); // socket.id -> { roomId, partnerId, yourAlias, partnerAlias, partnerGender, partnerUserId }
    this.pendingMatches = new Map(); // socket.id -> pending match reservation
    this.lastPartnerMap = new Map(); // account identity -> { identity, at }
    this.retryTimers = new Map(); // socket.id -> retry timer for last-partner avoidance
  }

  getUserIdentity(socket) {
    return socket?.data?.userId || socket?.id;
  }

  getBlockedUntilMs(socket) {
    const blockedUntil = Date.parse(
      socket?.data?.chatBlockedUntil || socket?.data?.studentUser?.pmcChatBlockedUntil || ''
    );
    return Number.isFinite(blockedUntil) ? blockedUntil : 0;
  }

  isSocketBlocked(socket) {
    return this.getBlockedUntilMs(socket) > Date.now();
  }

  getOnlineStats() {
    this.cleanDeadSockets();
    const onlineUsers = new Set();
    for (const socket of this.io.sockets.sockets.values()) {
      onlineUsers.add(this.getUserIdentity(socket));
    }
    return {
      waiting: this.waitingQueue.length,
      activeChats: this.userRooms.size / 2,
      totalConnected: onlineUsers.size
    };
  }

  updateUserAlias(userId, user) {
    for (const socket of this.io.sockets.sockets.values()) {
      if (socket.data?.userId !== userId) continue;

      socket.data.studentUser = {
        ...socket.data.studentUser,
        anonymousName: user.anonymousName,
        leelaUsername: user.leelaUsername
      };
      for (const queuedUser of this.waitingQueue) {
        if (this.getUserIdentity(queuedUser.socket) === userId) {
          queuedUser.alias = user.anonymousName;
        }
      }
      const session = this.userRooms.get(socket.id);
      if (!session) continue;

      session.yourAlias = user.anonymousName;
      socket.emit('own_alias_updated', { alias: user.anonymousName });

      const partnerSocket = this.io.sockets.sockets.get(session.partnerId);
      const partnerSession = this.userRooms.get(session.partnerId);
      if (partnerSession) partnerSession.partnerAlias = user.anonymousName;
      if (partnerSocket?.connected) {
        partnerSocket.emit('partner_alias_updated', {
          alias: user.anonymousName
        });
      }
    }

    for (const reservation of new Set(this.pendingMatches.values())) {
      if (this.getUserIdentity(reservation.socket) === userId) {
        reservation.userInfo.alias = user.anonymousName;
      }
      if (this.getUserIdentity(reservation.partnerSocket) === userId) {
        reservation.partnerInfo.alias = user.anonymousName;
      }
    }
  }

  cleanDeadSockets() {
    this.waitingQueue = this.waitingQueue.filter(item => item?.socket?.connected);
  }

  getActiveUserIdentities() {
    const active = new Set();
    for (const socketId of this.userRooms.keys()) {
      const socket = this.io.sockets.sockets.get(socketId);
      if (socket?.connected) active.add(this.getUserIdentity(socket));
    }
    return active;
  }

  getPendingIdentitySet() {
    const pending = new Set();
    for (const reservation of new Set(this.pendingMatches.values())) {
      pending.add(this.getUserIdentity(reservation.socket));
      pending.add(this.getUserIdentity(reservation.partnerSocket));
    }
    return pending;
  }

  removeFromQueue(socketId) {
    this.waitingQueue = this.waitingQueue.filter(item => item.socket.id !== socketId);
  }

  removeIdentityFromQueue(identity, exceptSocketId = null) {
    this.waitingQueue = this.waitingQueue.filter(item => (
      item.socket.id === exceptSocketId || this.getUserIdentity(item.socket) !== identity
    ));
  }

  clearRetryTimer(socketId) {
    const timer = this.retryTimers.get(socketId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(socketId);
    }
  }

  isEligibleForQueue(socket) {
    if (!socket?.connected || this.isSocketBlocked(socket)) return false;
    if (this.userRooms.has(socket.id) || this.pendingMatches.has(socket.id)) return false;
    return !this.waitingQueue.some(item => item.socket?.id === socket.id);
  }

  addToQueue(socket, userInfo) {
    if (!this.isEligibleForQueue(socket)) return;
    this.waitingQueue.push({
      socket,
      gender: userInfo.gender === 'female' ? 'female' : 'male',
      alias: userInfo.alias || userInfo.preferredAlias || getRandomAlias(),
      enteredAt: Date.now()
    });
    socket.emit('waiting', {
      message: 'Waiting at PMC...',
      queueSize: this.waitingQueue.length
    });
  }

  scheduleLastPartnerRetry(socket, userInfo) {
    this.clearRetryTimer(socket.id);
    const timer = setTimeout(() => {
      this.retryTimers.delete(socket.id);
      if (!this.isEligibleForQueue(socket)) return;
      this.enqueue(socket, {
        gender: userInfo.gender,
        preferredAlias: userInfo.alias
      }, { allowLastPartner: true });
    }, LAST_PARTNER_RETRY_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.retryTimers.set(socket.id, timer);
  }

  getRecentLastPartnerIdentity(identity) {
    const entry = this.lastPartnerMap.get(identity);
    if (!entry) return null;
    if (Date.now() - entry.at > LAST_PARTNER_COOLDOWN_MS) {
      this.lastPartnerMap.delete(identity);
      return null;
    }
    return entry;
  }

  requeueAfterFailedPair(socket, userInfo) {
    if (!this.isEligibleForQueue(socket)) return;
    this.addToQueue(socket, {
      gender: userInfo?.gender,
      alias: userInfo?.alias
    });
  }

  evictOtherSockets(socket, identity) {
    const others = [...this.io.sockets.sockets.values()].filter(candidate => (
      candidate.id !== socket.id &&
      candidate.connected &&
      this.getUserIdentity(candidate) === identity
    ));
    for (const other of others) {
      this.cancelPendingMatch(other);
      this.leaveRoom(other, 'left');
    }
  }

  connectToUser(socket, targetUser, userInfo = {}) {
    const requesterId = this.getUserIdentity(socket);
    if (requesterId === targetUser.id) return 'self';
    if (this.isSocketBlocked(socket)) return 'blocked';
    const targetBlockedUntil = Date.parse(targetUser.pmcChatBlockedUntil || '');
    if (Number.isFinite(targetBlockedUntil) && targetBlockedUntil > Date.now()) return 'offline';

    const activeUserIdentities = this.getActiveUserIdentities();
    const pendingUserIdentities = this.getPendingIdentitySet();
    if (
      activeUserIdentities.has(requesterId) ||
      pendingUserIdentities.has(requesterId)
    ) return 'requester_busy';

    const targetSockets = [...this.io.sockets.sockets.values()].filter(candidate => (
      candidate.connected &&
      candidate.data?.userId === targetUser.id &&
      !this.isSocketBlocked(candidate)
    ));
    if (targetSockets.length === 0) return 'offline';

    const availableSockets = targetSockets.filter(candidate => (
      !activeUserIdentities.has(targetUser.id) &&
      !pendingUserIdentities.has(targetUser.id) &&
      !this.userRooms.has(candidate.id) &&
      !this.pendingMatches.has(candidate.id)
    ));
    if (availableSockets.length === 0) return 'busy';

    const waitingTarget = availableSockets.find(candidate => (
      this.waitingQueue.some(item => item.socket?.id === candidate.id)
    ));
    const targetSocket = waitingTarget || availableSockets[0];
    const waitingItem = this.waitingQueue.find(item => item.socket?.id === targetSocket.id);

    this.removeIdentityFromQueue(requesterId);
    this.removeIdentityFromQueue(targetUser.id);

    const paired = this.pair(
      {
        socket,
        gender: userInfo.gender === 'female' ? 'female' : 'male',
        alias: userInfo.alias || socket.data?.studentUser?.anonymousName
      },
      waitingItem || {
        socket: targetSocket,
        gender: targetUser.gender === 'female' ? 'female' : 'male',
        alias: targetUser.anonymousName
      }
    );
    if (!paired) {
      this.requeueAfterFailedPair(targetSocket, waitingItem || {
        gender: targetUser.gender === 'female' ? 'female' : 'male',
        alias: targetUser.anonymousName
      });
      return 'busy';
    }
    return 'matched';
  }

  cancelPendingMatch(socket, requeuePartner = true) {
    const reservation = this.pendingMatches.get(socket.id);
    if (!reservation) return;

    clearTimeout(reservation.timer);
    if (this.pendingMatches.get(reservation.socket.id) === reservation) {
      this.pendingMatches.delete(reservation.socket.id);
    }
    if (this.pendingMatches.get(reservation.partnerSocket.id) === reservation) {
      this.pendingMatches.delete(reservation.partnerSocket.id);
    }

    const partner = reservation.socket.id === socket.id
      ? reservation.partnerSocket
      : reservation.socket;
    const partnerInfo = reservation.socket.id === socket.id
      ? reservation.partnerInfo
      : reservation.userInfo;
    if (!requeuePartner) return;
    this.requeueAfterFailedPair(partner, partnerInfo);
  }

  enqueue(socket, userInfo = {}, options = {}) {
    if (!socket?.connected || this.isSocketBlocked(socket)) return;
    const userIdentity = this.getUserIdentity(socket);
    this.evictOtherSockets(socket, userIdentity);
    this.cleanDeadSockets();
    this.removeIdentityFromQueue(userIdentity);
    this.cancelPendingMatch(socket);
    this.clearRetryTimer(socket.id);

    const normalizedInfo = {
      gender: userInfo.gender === 'female' ? 'female' : 'male',
      alias: userInfo.preferredAlias || userInfo.alias || getRandomAlias()
    };

    const activeUserIdentities = this.getActiveUserIdentities();
    const pendingUserIdentities = this.getPendingIdentitySet();
    const seenIdentities = new Set([userIdentity]);
    const validCandidates = this.waitingQueue.filter(item => {
      const candidateSocket = item?.socket;
      if (!candidateSocket?.connected || candidateSocket.id === socket.id) return false;
      if (this.isSocketBlocked(candidateSocket)) return false;
      const identity = this.getUserIdentity(candidateSocket);
      if (seenIdentities.has(identity)) return false;
      if (activeUserIdentities.has(identity) || pendingUserIdentities.has(identity)) return false;
      seenIdentities.add(identity);
      return true;
    });

    if (validCandidates.length === 0) {
      this.addToQueue(socket, normalizedInfo);
      return;
    }

    const lastPartner = this.getRecentLastPartnerIdentity(userIdentity);
    const candidatesExcludingLast = lastPartner
      ? validCandidates.filter(item => this.getUserIdentity(item.socket) !== lastPartner.identity)
      : validCandidates;

    if (candidatesExcludingLast.length === 0 && !options.allowLastPartner) {
      this.addToQueue(socket, normalizedInfo);
      this.scheduleLastPartnerRetry(socket, normalizedInfo);
      return;
    }

    const candidatesPool = candidatesExcludingLast.length > 0
      ? candidatesExcludingLast
      : validCandidates;
    const chosenPartner = candidatesPool[Math.floor(Math.random() * candidatesPool.length)];
    this.removeIdentityFromQueue(this.getUserIdentity(chosenPartner.socket));
    this.clearRetryTimer(chosenPartner.socket.id);
    const matchDelay = 1400 + Math.floor(Math.random() * 800);
    const reservation = {
      socket,
      userInfo: normalizedInfo,
      partnerSocket: chosenPartner.socket,
      partnerInfo: {
        gender: chosenPartner.gender,
        alias: chosenPartner.alias
      },
      timer: null
    };
    socket.emit('waiting', {
      message: 'Connecting to someone at Piya Milan Chauraha...',
      queueSize: this.waitingQueue.length
    });
    chosenPartner.socket.emit('waiting', {
      message: 'Connecting to someone at Piya Milan Chauraha...',
      queueSize: this.waitingQueue.length
    });

    reservation.timer = setTimeout(() => {
      if (
        this.pendingMatches.get(socket.id) !== reservation ||
        this.pendingMatches.get(chosenPartner.socket.id) !== reservation
      ) return;

      this.pendingMatches.delete(socket.id);
      this.pendingMatches.delete(chosenPartner.socket.id);
      const paired = (
        socket.connected &&
        chosenPartner.socket.connected &&
        !this.isSocketBlocked(socket) &&
        !this.isSocketBlocked(chosenPartner.socket)
      ) ? this.pair(
        { socket, ...reservation.userInfo },
        { socket: chosenPartner.socket, ...reservation.partnerInfo }
      ) : false;
      if (paired) return;
      this.requeueAfterFailedPair(socket, reservation.userInfo);
      this.requeueAfterFailedPair(chosenPartner.socket, reservation.partnerInfo);
    }, matchDelay);
    if (typeof reservation.timer.unref === 'function') reservation.timer.unref();

    this.pendingMatches.set(socket.id, reservation);
    this.pendingMatches.set(chosenPartner.socket.id, reservation);
  }

  pair(user1, user2) {
    if (
      !user1?.socket?.connected ||
      !user2?.socket?.connected ||
      this.getUserIdentity(user1.socket) === this.getUserIdentity(user2.socket) ||
      this.isSocketBlocked(user1.socket) ||
      this.isSocketBlocked(user2.socket)
    ) return false;

    const activeUserIdentities = this.getActiveUserIdentities();
    if (
      activeUserIdentities.has(this.getUserIdentity(user1.socket)) ||
      activeUserIdentities.has(this.getUserIdentity(user2.socket)) ||
      this.userRooms.has(user1.socket.id) ||
      this.userRooms.has(user2.socket.id)
    ) return false;

    const roomId = `chauraha_${uuidv4()}`;
    const s1 = user1.socket;
    const s2 = user2.socket;

    const alias1 = user1.alias || getRandomAlias();
    const alias2 = user2.alias || getRandomAlias(alias1);
    const gender1 = user1.gender === 'female' ? 'female' : 'male';
    const gender2 = user2.gender === 'female' ? 'female' : 'male';

    s1.join(roomId);
    s2.join(roomId);

    const now = Date.now();
    this.lastPartnerMap.set(this.getUserIdentity(s1), {
      identity: this.getUserIdentity(s2),
      at: now
    });
    this.lastPartnerMap.set(this.getUserIdentity(s2), {
      identity: this.getUserIdentity(s1),
      at: now
    });

    this.userRooms.set(s1.id, {
      roomId,
      partnerId: s2.id,
      yourAlias: alias1,
      partnerAlias: alias2,
      partnerGender: gender2,
      partnerUserId: s2.data?.userId
    });

    this.userRooms.set(s2.id, {
      roomId,
      partnerId: s1.id,
      yourAlias: alias2,
      partnerAlias: alias1,
      partnerGender: gender1,
      partnerUserId: s1.data?.userId
    });

    s1.emit('matched', {
      roomId,
      yourAlias: alias1,
      partnerAlias: alias2,
      yourGender: gender1,
      partnerGender: gender2,
      partnerStatus: 'Online'
    });

    s2.emit('matched', {
      roomId,
      yourAlias: alias2,
      partnerAlias: alias1,
      yourGender: gender2,
      partnerGender: gender1,
      partnerStatus: 'Online'
    });

    console.log(`[PMC Match] Paired ${s1.id} (${alias1}) with ${s2.id} (${alias2})`);
    return true;
  }

  sendMessage(socket, text, replyTo = null) {
    const session = this.userRooms.get(socket.id);
    if (!session) {
      socket.emit('error_message', { message: 'You are not in an active chat room.' });
      return;
    }
    if (typeof text !== 'string') return;
    const cleanText = text.trim();
    if (!cleanText) return;
    if (cleanText.length > MAX_CHAT_TEXT_LENGTH) {
      socket.emit('error_message', {
        message: `Messages cannot exceed ${MAX_CHAT_TEXT_LENGTH} characters.`
      });
      return;
    }

    const messageData = {
      id: uuidv4(),
      type: 'text',
      text: cleanText,
      senderAlias: session.yourAlias,
      isMe: false,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };
    const safeReply = sanitizeReplyTo(replyTo);
    if (safeReply) messageData.replyTo = safeReply;

    socket.to(session.roomId).emit('receive_message', messageData);
  }

  sendImage(socket, imageBase64, replyTo = null) {
    const session = this.userRooms.get(socket.id);
    if (!session) {
      socket.emit('error_message', { message: 'You are not in an active chat room.' });
      return;
    }
    if (typeof imageBase64 !== 'string') return;
    if (
      imageBase64.length > MAX_CHAT_IMAGE_LENGTH ||
      !CHAT_IMAGE_PATTERN.test(imageBase64)
    ) {
      socket.emit('error_message', {
        message: 'That photo could not be sent. Choose a smaller JPEG, PNG, or WebP image and try again.'
      });
      return;
    }

    const messageData = {
      id: uuidv4(),
      type: 'image',
      image: imageBase64,
      senderAlias: session.yourAlias,
      isMe: false,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };
    const safeReply = sanitizeReplyTo(replyTo);
    if (safeReply) messageData.replyTo = safeReply;

    socket.to(session.roomId).emit('receive_message', messageData);
  }

  sendTyping(socket, isTyping) {
    const session = this.userRooms.get(socket.id);
    if (session) {
      socket.to(session.roomId).emit('partner_typing', { isTyping: Boolean(isTyping) });
    }
  }

  getPartnerUserId(socket) {
    return this.userRooms.get(socket.id)?.partnerUserId || null;
  }

  blockChatAccess(userId, blockedUntil) {
    for (const socket of this.io.sockets.sockets.values()) {
      if (socket.data?.userId !== userId) continue;
      socket.data.chatBlockedUntil = blockedUntil;
      this.clearRetryTimer(socket.id);
      this.leaveRoom(socket, 'blocked');
      socket.emit('chat_access_blocked', {
        message: 'You have been blocked for two days because a girl reported you.',
        blockedUntil
      });
    }
    this.io.emit('online_stats', this.getOnlineStats());
  }

  next(socket, userInfo = {}) {
    this.leaveRoom(socket, 'skipped');
    this.enqueue(socket, userInfo);
  }

  // Strict ephemeral wipe: purge from memory immediately upon exit
  leaveRoom(socket, reason = 'left') {
    this.clearRetryTimer(socket.id);
    this.removeIdentityFromQueue(this.getUserIdentity(socket));
    this.cancelPendingMatch(socket);

    const session = this.userRooms.get(socket.id);
    if (!session) return;

    const { roomId, partnerId } = session;
    this.userRooms.delete(socket.id);
    socket.leave(roomId);
    this.userRooms.delete(partnerId);

    const partnerSocket = this.io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.leave(roomId);
      partnerSocket.emit('partner_disconnected', {
        reason: reason === 'skipped' ? 'Stranger skipped to someone new.' : 'Stranger left the chat.'
      });
    }
  }

  handleDisconnect(socket) {
    const identity = this.getUserIdentity(socket);
    this.clearRetryTimer(socket.id);
    this.lastPartnerMap.delete(identity);
    for (const [key, entry] of this.lastPartnerMap) {
      if (entry.identity === identity) this.lastPartnerMap.delete(key);
    }
    this.leaveRoom(socket, 'disconnected');
  }
}

module.exports = Matchmaker;
