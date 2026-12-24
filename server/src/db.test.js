const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { LocalDB } = require('./db');

function createTestDb() {
  const db = Object.create(LocalDB.prototype);
  db.users = [
    { id: 'student-girl', gender: 'female', email: 'girl@stu.manit.ac.in', anonymousName: 'Chat Girl', leelaUsername: 'LeelaGirl' },
    { id: 'student-boy', gender: 'male', email: 'boy@stu.manit.ac.in', anonymousName: 'Chat Boy', leelaUsername: 'LeelaBoy' },
    { id: 'student-other', gender: 'male', email: 'other@stu.manit.ac.in', anonymousName: 'Other Chat', leelaUsername: 'OtherLeela' }
  ];
  db.chatReports = [];
  db.reports = [];
  db.pushTokens = [];
  db.reels = [];
  db.studentIdentities = [{ email: 'girl@stu.manit.ac.in', gender: 'female' }];
  db.accountDeletionRequests = [];
  db.userNotifications = [];
  db.refreshUsers = () => {};
  db.findUserById = userId => db.users.find(user => user.id === userId) || null;
  return db;
}

test('scholar-number login resolves the account registered with its MANIT email', () => {
  const db = createTestDb();
  const user = db.users[0];
  user.scholarNo = '260123456';
  user.password = 'test-password';

  assert.equal(db.findUserByIdentifier('260123456'), user);
  assert.equal(db.loginUser('260123456', 'test-password'), user);
  assert.deepEqual(db.validateManitEmail('260123456@stu.manit.ac.in'), {
    valid: true,
    email: '260123456@stu.manit.ac.in',
    scholarNo: '260123456'
  });
});

test('global notification setting can be enabled and disabled with persistence', () => {
  const originalWriteFileSync = fs.writeFileSync;
  const writes = [];
  fs.writeFileSync = (file, data) => writes.push({ file, data });
  try {
    const db = createTestDb();
    db.notificationsEnabled = true;
    assert.equal(db.getNotificationsEnabled(), true);
    assert.equal(db.setNotificationsEnabled(false), false);
    assert.equal(db.getNotificationsEnabled(), false);
    assert.deepEqual(JSON.parse(writes[0].data), { notificationsEnabled: false });
    assert.equal(db.setNotificationsEnabled(true), true);
    assert.equal(db.getNotificationsEnabled(), true);
    assert.deepEqual(JSON.parse(writes[1].data), { notificationsEnabled: true });
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('global notification setting reverts in-memory state when persistence fails', () => {
  const originalWriteFileSync = fs.writeFileSync;
  const originalConsoleError = console.error;
  fs.writeFileSync = () => {
    throw new Error('disk unavailable');
  };
  console.error = () => {};
  try {
    const db = createTestDb();
    db.notificationsEnabled = true;
    assert.throws(() => db.setNotificationsEnabled(false), /Could not persist notification settings/);
    assert.equal(db.getNotificationsEnabled(), true);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
    console.error = originalConsoleError;
  }
});

test('reel and comment lists are cursor-paginated and replies notify the parent author', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    db.reels = Array.from({ length: 25 }, (_, index) => ({
      id: `reel-${String(index).padStart(2, '0')}`,
      createdAt: new Date(Date.now() - index * 1000).toISOString(),
      comments: []
    }));

    const firstReelPage = db.getReels('student-girl', { limit: 10 });
    const secondReelPage = db.getReels('student-girl', {
      limit: 10,
      cursor: firstReelPage.nextCursor
    });
    assert.equal(firstReelPage.data.length, 10);
    assert.equal(firstReelPage.hasMore, true);
    assert.equal(secondReelPage.data.length, 10);
    assert.equal(new Set([...firstReelPage.data, ...secondReelPage.data].map((reel) => reel.id)).size, 20);

    const reel = db.reels[0];
    const parent = db.addComment(reel.id, 'LeelaGirl', 'Original comment', '1st', 'student-girl');
    const reply = db.addComment(
      reel.id,
      'LeelaBoy',
      'A reply',
      '2nd',
      'student-boy',
      parent.comment.id
    );
    assert.equal(reply.comment.parentCommentId, parent.comment.id);
    assert.equal(reply.notification.userId, 'student-girl');
    assert.equal(db.countCommentReplies(parent.comment.id), 1);
    assert.equal(db.getUserNotifications('student-girl').length, 1);
    assert.equal(db.getUserNotifications('student-boy').length, 0);

    const replyPage = db.getReelComments(reel.id, {
      parentCommentId: parent.comment.id,
      limit: 20
    });
    assert.equal(replyPage.data.length, 1);
    assert.equal(replyPage.data[0].text, 'A reply');
    assert.equal(Object.hasOwn(replyPage.data[0], 'authorId'), false);

    assert.equal(db.markUserNotificationRead('student-girl', reply.notification.id), 1);
    assert.equal(db.markUserNotificationRead('student-girl', reply.notification.id), 1);
    assert.equal(db.countUnreadUserNotifications('student-girl'), 0);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('reel views are counted once per student and exposed on reels', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    const reel = db.addReel({
      creatorId: 'student-girl',
      creatorName: 'LeelaGirl',
      creatorYear: '1st',
      caption: 'Campus moment',
      videoUrl: 'https://example.test/reel.mp4'
    });
    assert.equal(reel.viewsCount, 0);
    assert.equal(Object.hasOwn(reel, 'viewedBy'), false);

    assert.deepEqual(db.recordReelView(reel.id, 'student-boy'), { counted: true, viewsCount: 1 });
    assert.deepEqual(db.recordReelView(reel.id, 'student-boy'), { counted: false, viewsCount: 1 });
    assert.deepEqual(db.recordReelView(reel.id, 'student-girl'), { counted: true, viewsCount: 2 });
    assert.equal(db.recordReelView('missing-reel', 'student-boy'), null);

    const withCounts = db.getReelWithCounts(reel.id, 'student-boy');
    assert.equal(withCounts.viewsCount, 2);
    assert.equal(Object.hasOwn(withCounts, 'viewedBy'), false);
    const page = db.getReels('student-boy', { limit: 10 });
    assert.equal(page.data[0].viewsCount, 2);
    assert.equal(Object.hasOwn(page.data[0], 'viewedBy'), false);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('deleting accounts and reels removes stale reply notifications', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    const otherComment = {
      id: 'comment-by-girl',
      authorId: 'student-girl',
      text: 'Keep this comment after account deletion'
    };
    db.reels = [
      { id: 'girl-reel', creatorId: 'student-girl', comments: [] },
      { id: 'boy-reel', creatorId: 'student-boy', comments: [otherComment] }
    ];
    db.reports = [];
    db.announcements = [];
    db.userNotifications = [
      { id: 'girl-notification', userId: 'student-girl', reelId: 'boy-reel' },
      { id: 'deleted-reel-notification', userId: 'student-boy', reelId: 'girl-reel' },
      { id: 'unrelated-notification', userId: 'student-other', reelId: 'boy-reel' }
    ];

    db.deleteUser('student-girl');
    assert.equal(otherComment.authorId, null);
    assert.deepEqual(db.userNotifications.map(({ id }) => id), [
      'unrelated-notification'
    ]);

    db.userNotifications.push({
      id: 'boy-reel-notification',
      userId: 'student-boy',
      reelId: 'boy-reel'
    });
    db.deleteReel('boy-reel');
    assert.deepEqual(db.userNotifications, []);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('chat and Leela usernames remain separate and unique', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    const updated = db.updateUsernames('student-girl', {
      anonymousName: 'New Chat Name',
      leelaUsername: 'NewLeelaName'
    });
    assert.equal(updated.anonymousName, 'New Chat Name');
    assert.equal(updated.leelaUsername, 'NewLeelaName');
    assert.throws(
      () => db.updateUsernames('student-girl', {
        anonymousName: 'New Chat Name',
        leelaUsername: 'new chat name'
      }),
      /must be different/
    );
    assert.throws(
      () => db.updateUsernames('student-girl', {
        anonymousName: 'CHAT BOY',
        leelaUsername: 'UniqueLeela'
      }),
      /PMC chat username is already taken/
    );
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('account deletion requests are unique while pending and retain the 24-hour deadline', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    const request = db.requestAccountDeletion('student-girl');
    const repeatedRequest = db.requestAccountDeletion('student-girl');

    assert.equal(repeatedRequest.id, request.id);
    assert.equal(db.accountDeletionRequests.length, 1);
    assert.equal(Date.parse(request.deleteAfter) - Date.parse(request.requestedAt), 24 * 60 * 60 * 1000);
    assert.equal(db.getAccountDeletionRequestForUser('student-girl').id, request.id);
    assert.equal(db.getDueAccountDeletionRequests(new Date(request.deleteAfter)).length, 1);
    assert.ok(db.users.some(user => user.id === 'student-girl'));
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('rejecting a deletion request retains the account and closes the pending request', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    const request = db.requestAccountDeletion('student-girl');
    const rejected = db.rejectAccountDeletionRequest(request.id);

    assert.equal(rejected.status, 'rejected');
    assert.equal(db.getAccountDeletionRequestForUser('student-girl'), null);
    assert.ok(db.users.some(user => user.id === 'student-girl'));
    assert.equal(db.rejectAccountDeletionRequest(request.id), null);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('approving a deletion removes the account and its reels but preserves the gender lock', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    db.reels = [
      { id: 'owned-reel', creatorId: 'student-girl', videoStorageKey: 'reel.mp4' },
      { id: 'other-reel', creatorId: 'student-boy' }
    ];
    const request = db.requestAccountDeletion('student-girl');
    const deletion = db.completeAccountDeletionRequest(request.id, 'approved');

    assert.equal(deletion.request.status, 'approved');
    assert.equal(db.findUserById('student-girl'), null);
    assert.deepEqual(db.reels.map(reel => reel.id), ['other-reel']);
    assert.deepEqual(db.studentIdentities, [{ email: 'girl@stu.manit.ac.in', gender: 'female' }]);
    assert.equal(db.completeAccountDeletionRequest(request.id, 'approved'), null);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('a deleted student cannot re-register with a different gender', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    db.deleteUser('student-girl');
    assert.throws(
      () => db.registerVerifiedUser({
        email: 'girl@stu.manit.ac.in',
        password: 'password',
        gender: 'male',
        anonymousName: 'New Chat Name'
      }),
      /must use the same gender/
    );
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('female PMC chat reports impose a persistent 48-hour block', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    const result = db.reportPmcChatUser('student-girl', 'student-boy', 'Safety concern in PMC chat');
    const remaining = Date.parse(result.blockedUntil) - Date.now();
    assert.ok(remaining >= 48 * 60 * 60 * 1000 - 100);
    assert.ok(remaining <= 48 * 60 * 60 * 1000 + 100);
    assert.equal(db.users[1].pmcChatBlockedUntil, result.blockedUntil);
    assert.equal(db.chatReports.length, 1);
    assert.throws(
      () => db.reportPmcChatUser('student-boy', 'student-other', 'Safety concern in PMC chat'),
      /Only female students/
    );
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('female PMC chat reporters can report only once in a rolling 24-hour period', () => {
  const originalWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = () => {};
  try {
    const db = createTestDb();
    db.reportPmcChatUser('student-girl', 'student-boy', 'Safety concern in PMC chat');

    assert.throws(
      () => db.reportPmcChatUser('student-girl', 'student-other', 'Safety concern in PMC chat'),
      /only one PMC chat report every 24 hours/
    );
    assert.equal(db.chatReports.length, 1);

    db.chatReports[0].createdAt = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1).toISOString();
    const nextReport = db.reportPmcChatUser('student-girl', 'student-other', 'Safety concern in PMC chat');
    assert.ok(nextReport.blockedUntil);
    assert.equal(db.chatReports.length, 2);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});
