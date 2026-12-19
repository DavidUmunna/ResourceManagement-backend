// backend/src/middlewares/errorHandler.js
class AppError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'AppError';
  }
}

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  // csurf: a missing or wrong CSRF token is the client's problem, not a server error
  if (err && err.code === 'EBADCSRFTOKEN') {
    return res.status(403).json({ success: false, error: 'Invalid or missing CSRF token' });
  }

  // Errors that already carry a client status (e.g. body-parser's 400 for malformed JSON)
  const clientStatus = err && (err.status || err.statusCode);
  if (!(err instanceof AppError) && clientStatus >= 400 && clientStatus < 500) {
    return res.status(clientStatus).json({ success: false, error: err.expose === false ? 'Bad request' : err.message });
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.message
    });
  } else {
    console.error('Unhandled error:', err);
    res.status(500).json({
      success: false,
      error: 'Internal server error'
    });
  }
};

// Last in the chain: no route matched. JSON instead of Express's default HTML "Cannot GET".
const notFound = (req, res) => {
  res.status(404).json({ success: false, error: `Not found: ${req.method} ${req.path}` });
};

module.exports={errorHandler,AppError,notFound}