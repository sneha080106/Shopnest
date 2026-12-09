const jwt = require('jsonwebtoken');
const User = require('../models/User');
const AppError = require('../utils/AppError');

const SESSION_ERROR = 'Session expired or invalid, please log in again';

async function protect(req, res, next) {
  let token;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  }
  if (!token) {
    return next(new AppError('Not authorized, please log in', 401));
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    // Bad signature, wrong algorithm, malformed or expired token.
    return next(new AppError(SESSION_ERROR, 401));
  }

  try {
    const user = await User.findById(decoded.id);
    if (!user) {
      return next(new AppError('User no longer exists', 401));
    }
    // A token issued before the last "log out everywhere" / password reset carries an older version.
    // Tokens issued before this feature have no version and count as version 0.
    if ((decoded.tv || 0) !== (user.tokenVersion || 0)) {
      return next(new AppError(SESSION_ERROR, 401));
    }
    req.user = user;
    next();
  } catch (err) {
    // A database failure is a server problem, not "your session expired": pass it on as a 500.
    return next(err);
  }
}

function adminOnly(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return next(new AppError('Admin access required', 403));
  }
  next();
}

module.exports = { protect, adminOnly };
