'use strict'
/**
 * require-safe-db — import/require this FIRST in any script that writes to the
 * database. Refuses (exit 2) unless the resolved DATABASE_URL/DIRECT_URL point
 * at a recognised disposable/local-test database. See db-guard.js.
 */
require('./db-guard').requireSafeDb(process.argv[1] || 'script')
