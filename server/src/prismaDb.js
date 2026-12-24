const crypto = require('crypto');
const { promisify } = require('util');
const { Prisma, PrismaClient } = require('@prisma/client');
const { v4: uuidv4 } = require('uuid');

const ACCOUNT_NOT_FOUND = 'Account not found. Please check your scholar number or register.';
const CHAT_REPORT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CHAT_REPORT_COOLDOWN_MESSAGE = 'You can submit only one PMC chat report every 24 hours.';
const ACCOUNT_DELETION_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const scrypt = promisify(crypto.scrypt);

function isAnonymousNameUniqueError(error) {
  if (error.code !== 'P2002') return false;
  const target = error.meta?.target;
  return Array.isArray(target)
    ? target.some(field => field === 'anonymous_name' || field === 'anonymousName')
    : typeof target === 'string' && (
      /anonymous[_A-Za-z]*name/i.test(target) || target.toLowerCase().includes('anonymous_name')
    );
}

function isLeelaUsernameUniqueError(error) {
  if (error.code !== 'P2002') return false;
  const target = error.meta?.target;
  return Array.isArray(target)
    ? target.some(field => field === 'leela_username' || field === 'leelaUsername')
    : typeof target === 'string' && /leela[_A-Za-z]*username/i.test(target);
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = await scrypt(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  const [salt, hash] = storedHash.split(':');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = await scrypt(password, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

class PrismaDB {
  constructor(LocalDB) {
    this.localHelpers = new LocalDB({ useLocalFiles: false });
    this.client = new PrismaClient();
  }

  validateManitEmail(...args) {
    return this.localHelpers.validateManitEmail(...args);
  }

  getAcademicYearFromScholarNo(...args) {
    return this.localHelpers.getAcademicYearFromScholarNo(...args);
  }

  saveOtp(...args) {
    return this.localHelpers.saveOtp(...args);
  }

  verifyOtp(...args) {
    return this.localHelpers.verifyOtp(...args);
  }

  clearOtp(...args) {
    return this.localHelpers.clearOtp(...args);
  }

  savePasswordResetOtp(...args) {
    return this.localHelpers.savePasswordResetOtp(...args);
  }

  verifyPasswordResetOtp(...args) {
    return this.localHelpers.verifyPasswordResetOtp(...args);
  }

  clearPasswordResetOtp(...args) {
    return this.localHelpers.clearPasswordResetOtp(...args);
  }

  async initialize() {
    await this.client.$connect();
    console.log('[Supabase] Connected using Prisma ORM.');
  }

  async checkConnection() {
    await this.client.$queryRaw`SELECT 1`;
    return true;
  }

  async close() {
    await this.client.$disconnect();
  }

  async findUserByEmail(email) {
    if (!email) return null;
    const user = await this.client.pmcUser.findUnique({
      where: { email: email.trim().toLowerCase() }
    });
    return user?.data || null;
  }

  async findUserByAnonymousName(anonymousName) {
    if (!anonymousName) return null;
    const user = await this.client.pmcUser.findUnique({
      where: { anonymousName: anonymousName.trim().toLowerCase() }
    });
    return user?.data || null;
  }

  async findUserByIdentifier(identifier) {
    if (!identifier) return null;
    const term = identifier.trim().toLowerCase();
    const user = await this.client.pmcUser.findFirst({
      where: {
        OR: [
          { email: term },
          { anonymousName: term },
          { scholarNo: term }
        ]
      }
    });
    return user?.data || null;
  }

  async findUserById(id) {
    if (!id) return null;
    const user = await this.client.pmcUser.findUnique({ where: { id } });
    return user?.data || null;
  }

  async getUsers() {
    const users = await this.client.pmcUser.findMany({ orderBy: { email: 'asc' } });
    return users.map(({ data, phone }) => ({
      ...data,
      phone: data.phone || phone || null
    }));
  }

  async registerVerifiedUser({
    email,
    password,
    gender,
    hostel,
    phone,
    anonymousName,
    academicYear
  }) {
    const validation = this.validateManitEmail(email);
    if (!validation.valid) throw new Error(validation.message);

    const cleanAnonymousName = (anonymousName || '').trim();
    if (!cleanAnonymousName) throw new Error('An anonymous persona name is required.');
    if (typeof password !== 'string' || !password.trim()) throw new Error('A password is required.');
    if (gender !== 'male' && gender !== 'female') throw new Error('Choose a valid student gender.');

    if (await this.findUserByEmail(validation.email)) {
      throw new Error('This college email is already registered. Please login.');
    }
    if (await this.findUserByAnonymousName(cleanAnonymousName)) {
      throw new Error('This anonymous persona name is already taken. Please choose another.');
    }

    const userId = `usr_${uuidv4().slice(0, 8)}`;
    const cleanPhone = typeof phone === 'string' ? phone.trim().slice(0, 30) : '';
    const newUser = {
      id: userId,
      email: validation.email,
      scholarNo: validation.scholarNo,
      gender: gender || 'male',
      academicYear: academicYear || this.getAcademicYearFromScholarNo(validation.scholarNo),
      hostel: hostel || 'Campus Hostel',
      phone: cleanPhone || null,
      anonymousName: cleanAnonymousName,
      leelaUsername: `Leela_${userId.slice(-8)}`,
      isEmailVerified: true,
      createdAt: new Date().toISOString()
    };
    const passwordHash = await hashPassword(password.trim());

    try {
      await this.client.$transaction(async (transaction) => {
        const identity = await transaction.pmcStudentIdentity.findUnique({
          where: { email: validation.email }
        });
        if (identity && identity.gender !== gender) {
          throw new Error(`This MANIT email is registered as ${identity.gender === 'female' ? 'a girl' : 'a boy'}. Re-registration must use the same gender.`);
        }
        if (!identity) {
          await transaction.pmcStudentIdentity.create({
            data: { email: validation.email, gender }
          });
        }
        await transaction.pmcUser.create({
          data: {
            id: newUser.id,
            email: newUser.email,
            anonymousName: newUser.anonymousName.toLowerCase(),
            leelaUsername: newUser.leelaUsername.toLowerCase(),
            scholarNo: newUser.scholarNo.toLowerCase(),
            phone: cleanPhone || null,
            data: { ...newUser, passwordHash }
          }
        });
      });
    } catch (error) {
      if (isAnonymousNameUniqueError(error)) {
        throw new Error('This anonymous persona name is already taken. Please choose another.');
      }
      if (error.code === 'P2002' && error.meta?.target?.includes('email')) {
        throw new Error('This college email is already registered. Please login.');
      }
      throw error;
    }

    this.clearOtp(validation.email);
    return newUser;
  }

  registerUser(userData) {
    return this.registerVerifiedUser(userData);
  }

  async requestAccountDeletion(userId) {
    const user = await this.client.pmcUser.findUnique({ where: { id: userId } });
    if (!user) return null;
    const existing = await this.client.pmcAccountDeletionRequest.findFirst({
      where: { userId, status: 'pending' }
    });
    if (existing) return existing;

    const requestedAt = new Date();
    try {
      return await this.client.pmcAccountDeletionRequest.create({
        data: {
          id: `deletion_${uuidv4()}`,
          userId,
          email: user.email,
          displayName: user.data.anonymousName || 'Student',
          gender: user.data.gender || 'male',
          requestedAt,
          deleteAfter: new Date(requestedAt.getTime() + 24 * 60 * 60 * 1000)
        }
      });
    } catch (error) {
      if (error.code === 'P2002') {
        const pending = await this.client.pmcAccountDeletionRequest.findFirst({
          where: { userId, status: 'pending' }
        });
        if (pending) return pending;
      }
      throw error;
    }
  }

  async getAccountDeletionRequestForUser(userId) {
    return this.client.pmcAccountDeletionRequest.findFirst({
      where: { userId, status: 'pending' },
      orderBy: { requestedAt: 'desc' }
    });
  }

  async getAccountDeletionRequests({ status = 'pending' } = {}) {
    return this.client.pmcAccountDeletionRequest.findMany({
      where: status ? { status } : undefined,
      orderBy: { requestedAt: 'asc' }
    });
  }

  async getDueAccountDeletionRequests(now = new Date()) {
    return this.client.pmcAccountDeletionRequest.findMany({
      where: { status: 'pending', deleteAfter: { lte: now } },
      orderBy: { deleteAfter: 'asc' }
    });
  }

  async rejectAccountDeletionRequest(requestId) {
    const result = await this.client.pmcAccountDeletionRequest.updateMany({
      where: { id: requestId, status: 'pending' },
      data: { status: 'rejected', resolvedAt: new Date() }
    });
    if (!result.count) return null;
    return this.client.pmcAccountDeletionRequest.findUnique({ where: { id: requestId } });
  }

  async completeAccountDeletionRequest(requestId, status = 'approved') {
    return this.client.$transaction(async (transaction) => {
      const claim = await transaction.pmcAccountDeletionRequest.updateMany({
        where: { id: requestId, status: 'pending' },
        data: { status: 'processing' }
      });
      if (!claim.count) return null;
      const request = await transaction.pmcAccountDeletionRequest.findUnique({
        where: { id: requestId }
      });
      if (!request) return null;

      const user = await transaction.pmcUser.findUnique({ where: { id: request.userId } });
      let deletedUser = null;
      let reels = [];
      if (user) {
        deletedUser = user.data;
        reels = await transaction.pmcReel.findMany({
          where: { creatorId: request.userId },
          select: { id: true, data: true }
        });
        await transaction.pmcReel.deleteMany({ where: { creatorId: request.userId } });
        await transaction.pmcUserNotification.deleteMany({
          where: { reelId: { in: reels.map((reel) => reel.id) } }
        });
        await transaction.pmcUser.delete({ where: { id: request.userId } });
      }

      const updatedRequest = await transaction.pmcAccountDeletionRequest.update({
        where: { id: requestId },
        data: { status, resolvedAt: new Date() }
      });
      const deletedReelFiles = [];
      const deletedReelStorageKeys = [];
      for (const { data } of reels) {
        if (data.videoStorageKey) deletedReelStorageKeys.push(data.videoStorageKey);
        if (data.videoUrl && data.videoUrl.includes('/uploads/')) {
          const filename = data.videoUrl.split('/uploads/').pop();
          if (filename) deletedReelFiles.push(filename);
        }
      }
      return {
        deletedUser,
        deletedReelFiles,
        deletedReelStorageKeys,
        request: updatedRequest
      };
    }, ACCOUNT_DELETION_TRANSACTION_OPTIONS);
  }

  async loginUser(identifier, password) {
    const user = await this.findUserByIdentifier(identifier);
    if (!user) throw new Error(ACCOUNT_NOT_FOUND);
    const passwordMatches = user.passwordHash
      ? await verifyPassword(password.trim(), user.passwordHash)
      : user.password === password.trim();
    if (!passwordMatches) throw new Error('Incorrect password. Please try again.');
    if (!user.academicYear) {
      user.academicYear = this.getAcademicYearFromScholarNo(user.scholarNo);
    }
    delete user.password;
    delete user.passwordHash;
    return user;
  }

  async updatePasswordByEmail(email, password) {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.client.pmcUser.findUnique({ where: { email: normalizedEmail } });
    if (!user) return null;

    const passwordHash = await hashPassword(password);
    const data = { ...user.data, passwordHash };
    delete data.password;
    const updated = await this.client.pmcUser.update({
      where: { email: normalizedEmail },
      data: { data }
    });
    return updated.data;
  }

  async updateUsernames(userId, { anonymousName, leelaUsername }) {
    const user = await this.client.pmcUser.findUnique({ where: { id: userId } });
    if (!user) return null;

    const chatName = typeof anonymousName === 'string'
      ? anonymousName.trim()
      : user.data.anonymousName;
    const reelName = typeof leelaUsername === 'string'
      ? leelaUsername.trim()
      : user.data.leelaUsername;
    if (!chatName || !reelName) {
      throw new Error('Both PMC chat and Leela usernames are required.');
    }
    if (chatName.length > 30 || reelName.length > 30) {
      throw new Error('Usernames cannot exceed 30 characters.');
    }
    if (chatName.toLowerCase() === reelName.toLowerCase()) {
      throw new Error('Your Leela username must be different from your PMC chat username.');
    }

    const [existingChatUser, existingLeelaUser] = await Promise.all([
      this.client.pmcUser.findFirst({
        where: {
          anonymousName: chatName.toLowerCase(),
          NOT: { id: userId }
        }
      }),
      this.client.pmcUser.findFirst({
        where: {
          leelaUsername: reelName.toLowerCase(),
          NOT: { id: userId }
        }
      })
    ]);
    if (existingChatUser) {
      throw new Error('This PMC chat username is already taken. Please choose another.');
    }
    if (existingLeelaUser) {
      throw new Error('This Leela username is already taken. Please choose another.');
    }

    const data = { ...user.data, anonymousName: chatName, leelaUsername: reelName };
    try {
      const updated = await this.client.pmcUser.update({
        where: { id: userId },
        data: {
          anonymousName: chatName.toLowerCase(),
          leelaUsername: reelName.toLowerCase(),
          data
        }
      });
      return updated.data;
    } catch (error) {
      if (isAnonymousNameUniqueError(error)) {
        throw new Error('This PMC chat username is already taken. Please choose another.');
      }
      if (isLeelaUsernameUniqueError(error)) {
        throw new Error('This Leela username is already taken. Please choose another.');
      }
      throw error;
    }
  }

  async reportPmcChatUser(reporterId, reportedUserId, reason) {
    try {
      return await this.client.$transaction(async (transaction) => {
        const [reporter, reportedUser] = await Promise.all([
          transaction.pmcUser.findUnique({ where: { id: reporterId } }),
          transaction.pmcUser.findUnique({ where: { id: reportedUserId } })
        ]);
        if (!reporter || !reportedUser) return null;
        if (reporter.data.gender !== 'female') {
          throw new Error('Only female students can report accounts from PMC chat.');
        }
        if (reporterId === reportedUserId) {
          throw new Error('You cannot report your own account.');
        }

        const now = Date.now();
        const recentReport = await transaction.pmcChatReport.findFirst({
          where: {
            reporterId,
            createdAt: { gte: new Date(now - CHAT_REPORT_COOLDOWN_MS) }
          },
          select: { id: true }
        });
        if (recentReport) throw new Error(CHAT_REPORT_COOLDOWN_MESSAGE);

        const existingBlock = Date.parse(reportedUser.data.pmcChatBlockedUntil || '');
        const blockedUntil = new Date(
          Math.max(now + 2 * 24 * 60 * 60 * 1000, Number.isFinite(existingBlock) ? existingBlock : 0)
        );
        await transaction.pmcUser.update({
          where: { id: reportedUserId },
          data: {
            data: {
              ...reportedUser.data,
              pmcChatBlockedUntil: blockedUntil.toISOString()
            }
          }
        });
        await transaction.pmcChatReport.create({
          data: {
            id: `chat_report_${uuidv4()}`,
            reporterId,
            reportedUserId,
            reason,
            blockedUntil
          }
        });
        return { blockedUntil: blockedUntil.toISOString() };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error.code === 'P2003' || error.code === 'P2025') return null;
      if (error.code === 'P2034') {
        const recentReport = await this.client.pmcChatReport.findFirst({
          where: {
            reporterId,
            createdAt: { gte: new Date(Date.now() - CHAT_REPORT_COOLDOWN_MS) }
          },
          select: { id: true }
        });
        if (recentReport) throw new Error(CHAT_REPORT_COOLDOWN_MESSAGE);
      }
      throw error;
    }
  }

  async updateUserAvatar(userId, avatarStorageKey) {
    const user = await this.client.pmcUser.findUnique({ where: { id: userId } });
    if (!user) return null;

    const data = { ...user.data, avatarStorageKey };
    const updated = await this.client.pmcUser.update({
      where: { id: userId },
      data: { data }
    });
    return updated.data;
  }

  async deleteUser(userId) {
    return this.client.$transaction(async (transaction) => {
      const user = await transaction.pmcUser.findUnique({ where: { id: userId } });
      if (!user) return null;
      const reels = await transaction.pmcReel.findMany({
        where: { creatorId: userId },
        select: { id: true, data: true }
      });
      await transaction.pmcReel.deleteMany({ where: { creatorId: userId } });
      await transaction.pmcUserNotification.deleteMany({
        where: { reelId: { in: reels.map((reel) => reel.id) } }
      });
      await transaction.pmcAccountDeletionRequest.deleteMany({ where: { userId } });
      await transaction.pmcUser.delete({ where: { id: userId } });

      const deletedReelFiles = [];
      const deletedReelStorageKeys = [];
      for (const { data } of reels) {
        if (data.videoStorageKey) deletedReelStorageKeys.push(data.videoStorageKey);
        if (data.videoUrl && data.videoUrl.includes('/uploads/')) {
          const filename = data.videoUrl.split('/uploads/').pop();
          if (filename) deletedReelFiles.push(filename);
        }
      }
      return {
        deletedUser: user.data,
        deletedReelIds: reels.map((reel) => reel.id),
        deletedReelFiles,
        deletedReelStorageKeys
      };
    }, ACCOUNT_DELETION_TRANSACTION_OPTIONS);
  }

  async registerPushToken(userId, token, platform) {
    const user = await this.client.pmcUser.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) return null;
    return this.client.pmcPushToken.upsert({
      where: { token },
      create: { token, userId, platform },
      update: { userId, platform }
    });
  }

  async getPushTokens(userId = null) {
    return this.client.pmcPushToken.findMany({
      where: userId ? { userId } : {},
      select: { token: true, userId: true }
    });
  }

  async removePushTokens(tokens) {
    if (!tokens.length) return;
    await this.client.pmcPushToken.deleteMany({ where: { token: { in: tokens } } });
  }

  async removePushTokenForUser(userId, token) {
    await this.client.pmcPushToken.deleteMany({ where: { userId, token } });
  }

  async getNotificationsEnabled() {
    const settings = await this.client.pmcAppSettings.findUnique({ where: { id: 'global' } });
    if (!settings) throw new Error('Notification settings are not initialized.');
    return settings.notificationsEnabled;
  }

  async setNotificationsEnabled(enabled) {
    const settings = await this.client.pmcAppSettings.upsert({
      where: { id: 'global' },
      create: { id: 'global', notificationsEnabled: enabled },
      update: { notificationsEnabled: enabled }
    });
    return settings.notificationsEnabled;
  }

  async addAnnouncement({ id, title, message }) {
    return this.client.pmcAnnouncement.create({ data: { id, title, message } });
  }

  async getAnnouncements(limit = null) {
    return this.client.pmcAnnouncement.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(limit == null ? {} : { take: limit })
    });
  }

  async deleteAnnouncement(id) {
    const result = await this.client.pmcAnnouncement.deleteMany({ where: { id } });
    return result.count > 0;
  }

  async addAppRelease(release) {
    return this.client.pmcAppRelease.create({ data: release });
  }

  async getAppRelease() {
    return this.client.pmcAppRelease.findFirst({ orderBy: { versionCode: 'desc' } });
  }

  async getAppReleases(limit = 10) {
    return this.client.pmcAppRelease.findMany({
      orderBy: { versionCode: 'desc' },
      take: limit
    });
  }

  async getReels(userId, options = {}) {
    const { limit, cursor, includeComments = true, creatorId = null } = options;
    const whereConditions = [];
    if (creatorId) whereConditions.push({ creatorId });
    if (cursor) {
      whereConditions.push({
        OR: [
          { createdAt: { lt: new Date(cursor.createdAt) } },
          { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } }
        ]
      });
    }
    const where = whereConditions.length === 0
      ? {}
      : whereConditions.length === 1
        ? whereConditions[0]
        : { AND: whereConditions };
    const reels = await this.client.pmcReel.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(Number.isInteger(limit) ? { take: limit + 1 } : {}),
      include: {
        _count: { select: { likes: true, comments: true, views: true } },
        likes: userId ? { where: { userId }, select: { userId: true } } : false,
        ...(includeComments ? { comments: { orderBy: { createdAt: 'desc' } } } : {})
      }
    });
    const hasMore = Number.isInteger(limit) && reels.length > limit;
    const page = hasMore ? reels.slice(0, limit) : reels;
    const data = page.map(({ data, _count, likes, comments }) => ({
      ...data,
      likesCount: _count.likes,
      viewsCount: _count.views,
      commentsCount: _count.comments,
      isLiked: (likes || []).length > 0,
      comments: includeComments ? comments.map((comment) => ({
        id: comment.id,
        user: comment.user,
        userYear: comment.userYear,
        text: comment.text,
        parentCommentId: comment.parentCommentId,
        createdAt: comment.createdAt.toISOString()
      })) : []
    }));
    if (!Number.isInteger(limit)) return data;
    const lastReel = page[page.length - 1];
    return {
      data,
      hasMore,
      nextCursor: hasMore && lastReel
        ? { id: lastReel.id, createdAt: lastReel.createdAt.toISOString() }
        : null
    };
  }

  async getReelWithCounts(reelId, userId) {
    const reel = await this.client.pmcReel.findUnique({
      where: { id: reelId },
      include: {
        _count: { select: { likes: true, comments: true, views: true } },
        likes: userId ? { where: { userId }, select: { userId: true } } : false
      }
    });
    if (!reel) return null;
    return {
      ...reel.data,
      likesCount: reel._count.likes,
      viewsCount: reel._count.views,
      commentsCount: reel._count.comments,
      isLiked: (reel.likes || []).length > 0,
      comments: []
    };
  }

  async getReelComments(reelId, { parentCommentId = null, cursor = null, limit = 20 } = {}) {
    if (parentCommentId) {
      const parent = await this.client.pmcReelComment.findFirst({
        where: { id: parentCommentId, reelId, parentCommentId: null },
        select: { id: true }
      });
      if (!parent) return null;
    }
    const where = { reelId, parentCommentId };
    if (cursor) {
      where.OR = [
        { createdAt: { lt: new Date(cursor.createdAt) } },
        { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } }
      ];
    }
    const comments = await this.client.pmcReelComment.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { _count: { select: { replies: true } } }
    });
    const hasMore = comments.length > limit;
    const page = hasMore ? comments.slice(0, limit) : comments;
    return {
      data: page.map((comment) => ({
        id: comment.id,
        user: comment.user,
        userYear: comment.userYear,
        text: comment.text,
        parentCommentId: comment.parentCommentId,
        replyCount: comment._count.replies,
        createdAt: comment.createdAt.toISOString()
      })),
      hasMore,
      nextCursor: hasMore && page.length
        ? { id: page[page.length - 1].id, createdAt: page[page.length - 1].createdAt.toISOString() }
        : null
    };
  }

  async getReel(reelId) {
    const reel = await this.client.pmcReel.findUnique({ where: { id: reelId } });
    return reel?.data || null;
  }

  async deleteReel(reelId) {
    return this.client.$transaction(async (transaction) => {
      const reel = await transaction.pmcReel.findUnique({ where: { id: reelId } });
      if (!reel) return null;
      await transaction.pmcReel.delete({ where: { id: reelId } });
      await transaction.pmcUserNotification.deleteMany({ where: { reelId } });
      await transaction.pmcAnnouncement.deleteMany({ where: { id: `reel_${reelId}` } });
      const deletedReelFiles = [];
      if (reel.data.videoUrl && reel.data.videoUrl.includes('/uploads/')) {
        const filename = reel.data.videoUrl.split('/uploads/').pop();
        if (filename) deletedReelFiles.push(filename);
      }
      return {
        deletedReel: reel.data,
        deletedReelFiles,
        deletedReelStorageKeys: reel.data.videoStorageKey ? [reel.data.videoStorageKey] : []
      };
    });
  }

  async getReelReports({ status } = {}) {
    const reports = await this.client.pmcReelReport.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: 'desc' },
      include: { reel: true, reporter: true }
    });
    return reports.map(({ reel, reporter, ...report }) => ({
      ...report,
      reel: reel.data,
      reporter: reporter.data
    }));
  }

  async addReelReport(reelId, reporterId, reason) {
    try {
      const report = await this.client.pmcReelReport.create({
        data: { id: `report_${uuidv4()}`, reelId, reporterId, reason },
        include: { reel: true, reporter: true }
      });
      return {
        ...report,
        reel: report.reel.data,
        reporter: report.reporter.data
      };
    } catch (error) {
      if (error.code === 'P2002') return { duplicate: true };
      if (error.code === 'P2003' || error.code === 'P2025') return null;
      throw error;
    }
  }

  async updateReelReportStatus(reportId, status) {
    try {
      return await this.client.pmcReelReport.update({
        where: { id: reportId },
        data: { status, reviewedAt: new Date() }
      });
    } catch (error) {
      if (error.code === 'P2025') return null;
      throw error;
    }
  }

  async addReel({
    creatorId,
    creatorName,
    creatorYear,
    caption,
    videoUrl,
    videoStorageKey,
    audioTitle,
    tags,
    trimStart,
    trimEnd,
    cropMode,
    audioMode,
    audioStart,
    muteOriginalAudio
  }) {
    const newReel = {
      id: `reel_${Date.now()}_${uuidv4().slice(0, 6)}`,
      creatorId,
      creatorName: creatorName || 'Campus Creator',
      creatorYear: creatorYear || 'Student',
      caption: caption || 'Campus moment on Leela',
      videoUrl,
      videoStorageKey: videoStorageKey || null,
      trimStart: Number(trimStart) || 0,
      trimEnd: Number(trimEnd) || 0,
      cropMode: cropMode || '9:16',
      likesCount: 0,
      viewsCount: 0,
      commentsCount: 0,
      isLiked: false,
      audioTitle: audioTitle || 'Original Audio',
      audioMode: audioMode || 'original',
      audioStart: Number(audioStart) || 0,
      muteOriginalAudio: Boolean(muteOriginalAudio),
      tags: tags || ['#PMC', '#MANIT', '#Leela'],
      comments: [],
      createdAt: new Date().toISOString()
    };

    await this.client.pmcReel.create({
      data: {
        id: newReel.id,
        creatorId: creatorId || null,
        createdAt: new Date(newReel.createdAt),
        data: newReel
      }
    });
    return newReel;
  }

  async toggleLike(reelId, userId) {
    return this.client.$transaction(async (transaction) => {
      const reels = await transaction.$queryRaw`
        SELECT "id" FROM "pmc_reels" WHERE "id" = ${reelId} FOR UPDATE
      `;
      if (reels.length === 0) return null;
      const existing = await transaction.pmcReelLike.findUnique({
        where: { reelId_userId: { reelId, userId } }
      });
      if (existing) {
        await transaction.pmcReelLike.delete({
          where: { reelId_userId: { reelId, userId } }
        });
      } else {
        await transaction.pmcReelLike.create({ data: { reelId, userId } });
      }
      const likesCount = await transaction.pmcReelLike.count({ where: { reelId } });
      return { isLiked: !existing, likesCount };
    });
  }

  async recordReelView(reelId, userId) {
    if (!reelId || !userId) return null;
    try {
      await this.client.pmcReelView.create({ data: { reelId, userId } });
      const viewsCount = await this.client.pmcReelView.count({ where: { reelId } });
      return { counted: true, viewsCount };
    } catch (error) {
      if (error.code === 'P2002') {
        const reel = await this.client.pmcReel.findUnique({
          where: { id: reelId },
          select: { id: true }
        });
        if (!reel) return null;
        const viewsCount = await this.client.pmcReelView.count({ where: { reelId } });
        return { counted: false, viewsCount };
      }
      if (error.code === 'P2003' || error.code === 'P2025') return null;
      throw error;
    }
  }

  async addComment(reelId, user, text, userYear, authorId, parentCommentId = null) {
    const comment = {
      id: `c_${uuidv4()}`,
      user: user || 'Anonymous Student',
      userYear: userYear || 'Student',
      text,
      parentCommentId
    };
    try {
      return await this.client.$transaction(async (transaction) => {
        const parent = parentCommentId
          ? await transaction.pmcReelComment.findFirst({
            where: { id: parentCommentId, reelId, parentCommentId: null },
            select: { id: true, userId: true }
          })
          : null;
        if (parentCommentId && !parent) return null;

        const savedComment = await transaction.pmcReelComment.create({
          data: {
            ...comment,
            reelId,
            userId: authorId
          }
        });
        comment.createdAt = savedComment.createdAt.toISOString();
        let notification = null;
        if (parent?.userId && parent.userId !== authorId) {
          notification = await transaction.pmcUserNotification.create({
            data: {
              id: `notification_${uuidv4()}`,
              userId: parent.userId,
              type: 'comment_reply',
              title: `${comment.user} replied to your comment`,
              message: text.slice(0, 180),
              reelId,
              commentId: parentCommentId
            }
          });
        }
        return {
          comment: { ...comment, replyCount: 0 },
          parentAuthorId: parent?.userId || null,
          notification
        };
      });
    } catch (error) {
      if (error.code === 'P2003' || error.code === 'P2025') return null;
      throw error;
    }
  }

  async countReelComments(reelId) {
    return this.client.pmcReelComment.count({ where: { reelId } });
  }

  countCommentReplies(parentCommentId) {
    return this.client.pmcReelComment.count({ where: { parentCommentId } });
  }

  getUserNotifications(userId, limit = 50) {
    return this.client.pmcUserNotification.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      select: {
        id: true,
        type: true,
        title: true,
        message: true,
        reelId: true,
        commentId: true,
        createdAt: true,
        readAt: true
      }
    });
  }

  countUnreadUserNotifications(userId) {
    return this.client.pmcUserNotification.count({ where: { userId, readAt: null } });
  }

  async markUserNotificationRead(userId, notificationId = null) {
    if (notificationId) {
      const existing = await this.client.pmcUserNotification.findFirst({
        where: { id: notificationId, userId },
        select: { id: true }
      });
      if (!existing) return 0;
      await this.client.pmcUserNotification.updateMany({
        where: { id: notificationId, userId, readAt: null },
        data: { readAt: new Date() }
      });
      return 1;
    }
    const result = await this.client.pmcUserNotification.updateMany({
      where: {
        userId,
        readAt: null
      },
      data: { readAt: new Date() }
    });
    return result.count;
  }
}

module.exports = PrismaDB;
