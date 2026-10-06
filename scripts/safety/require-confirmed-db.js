'use strict'
/**
 * require-confirmed-db — for recovery/migration scripts that may legitimately
 * target a non-disposable database. Refuses (exit 2) unless the target is a
 * disposable local DB OR the operator has explicitly confirmed the exact target
 * via IMBONI_DB_CONFIRM=<fingerprint> (see `npm run db:which`), plus
 * IMBONI_ALLOW_PRODUCTION_DB=YES for production-like targets.
 */
require('./db-guard').requireConfirmedDb(process.argv[1] || 'script')
