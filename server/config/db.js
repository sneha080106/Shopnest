const mongoose = require('mongoose');
const { resolveAutoIndex } = require('../utils/autoIndex');

async function connectDB() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    throw new Error('MONGO_URI is not set. Check your .env file.');
  }
  const { autoIndex } = resolveAutoIndex(process.env);
  try {
    const conn = await mongoose.connect(uri, { autoIndex });
    console.log(`MongoDB connected: ${conn.connection.host}/${conn.connection.name}`);
    if (!autoIndex) {
      console.log('Automatic index creation is OFF. Create indexes with: npm run indexes:check (see README, "Database indexes").');
    }
  } catch (err) {
    console.error('MongoDB connection failed:', err.message);
    process.exit(1);
  }
}

module.exports = connectDB;
