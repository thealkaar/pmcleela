const test = require('node:test');
const assert = require('node:assert/strict');
const PrismaDB = require('./prismaDb');

test('account deletion uses an extended interactive transaction and returns media for cleanup', async () => {
  const db = Object.create(PrismaDB.prototype);
  const request = { id: 'deletion-1', userId: 'student-1' };
  const updatedRequest = { ...request, status: 'approved' };
  let transactionOptions;

  db.client = {
    $transaction: async (callback, options) => {
      transactionOptions = options;
      return callback({
        pmcAccountDeletionRequest: {
          updateMany: async () => ({ count: 1 }),
          findUnique: async () => request,
          update: async () => updatedRequest
        },
        pmcUser: {
          findUnique: async () => ({ data: { id: 'student-1' } }),
          delete: async () => ({})
        },
        pmcReel: {
          findMany: async () => [{
            id: 'reel-1',
            data: {
              videoStorageKey: 'reels/reel-1.mp4',
              videoUrl: 'https://example.test/uploads/reel-1.mp4'
            }
          }],
          deleteMany: async () => ({ count: 1 })
        },
        pmcUserNotification: {
          deleteMany: async () => ({ count: 1 })
        }
      });
    }
  };

  const deletion = await db.completeAccountDeletionRequest(request.id, 'approved');

  assert.deepEqual(transactionOptions, { maxWait: 10_000, timeout: 30_000 });
  assert.deepEqual(deletion, {
    deletedUser: { id: 'student-1' },
    deletedReelFiles: ['reel-1.mp4'],
    deletedReelStorageKeys: ['reels/reel-1.mp4'],
    request: updatedRequest
  });
});

test('reel views are unique per user and report counted state', async () => {
  const db = Object.create(PrismaDB.prototype);
  let count = 0;
  let duplicate = false;
  let created = 0;
  db.client = {
    pmcReelView: {
      create: async ({ data }) => {
        if (duplicate) {
          const error = new Error('duplicate');
          error.code = 'P2002';
          throw error;
        }
        created += 1;
        count += 1;
        return { ...data, createdAt: new Date() };
      },
      count: async () => count
    },
    pmcReel: {
      findUnique: async ({ where }) => (
        where.id === 'reel-1' ? { id: 'reel-1' } : null
      )
    }
  };

  assert.deepEqual(await db.recordReelView('reel-1', 'student-1'), {
    counted: true,
    viewsCount: 1
  });
  duplicate = true;
  assert.deepEqual(await db.recordReelView('reel-1', 'student-1'), {
    counted: false,
    viewsCount: 1
  });
  assert.equal(created, 1);
  assert.equal(await db.recordReelView('missing-reel', 'student-1'), null);
});
