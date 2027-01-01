/**
 * @module AuthService
 * @description Service for user authentication, registration, and token management
 */

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const userAccountModel = require('../../models/userAccount');
const logger = require('../../utils/logger').logger;
const { requireSecret } = require('../../utils/secret');

// JWT signing key. Required from the environment; in production a missing value
// is fatal rather than silently falling back to a committed (public) default,
// which would let anyone forge a valid token. See utils/secret.js.
const JWT_SECRET = requireSecret('JWT_SECRET');
const JWT_ALGORITHM = 'HS256'; // jwt.sign default; pin on verify to reject alg confusion
const JWT_EXPIRATION = '24h';
const SALT_ROUNDS = 10;

// Expected auth failure, marked with a typed code (same pattern as the model
// layer's NOT_FOUND) so routes never branch on — or echo — message prose.
// Deliberately identical for unknown-user and wrong-password (no user enumeration).
function invalidCredentials() {
  const err = new Error('Invalid credentials');
  err.code = 'INVALID_CREDENTIALS';
  return err;
}

/**
 * Register a new user
 * @param {Object} userData - User data
 * @param {number} userData.player_id - Torn player ID
 * @param {string} [userData.name] - User's name, the username when left out
 * @param {string} userData.username - Username for login
 * @param {string} userData.password - Password (will be hashed)
 * @param {Object} [userData.preferences] - User preferences
 * @returns {Promise<Object>} Created user (without password)
 * @throws {Error} code USER_EXISTS: this player already has an account
 * @throws {Error} code USERNAME_TAKEN: another player uses this username
 */
async function registerUser(userData) {
  try {
    // Check if user already exists
    const existingUser = await userAccountModel.getUserAccountById(userData.player_id);
    if (existingUser) {
      // Typed code so the route can distinguish this EXPECTED failure from an
      // unexpected DB/bcrypt error without matching message prose (see #40/#50:
      // unexpected errors must 500 generically, never echo error.message).
      const err = new Error('User already exists');
      err.code = 'USER_EXISTS';
      throw err;
    }
    if (await userAccountModel.getUserAccountByUsername(userData.username)) {
      const err = new Error('Username already taken');
      err.code = 'USERNAME_TAKEN';
      throw err;
    }
    const name = userData.name || userData.username;
    
    // Hash the password
    const password_hash = await bcrypt.hash(userData.password, SALT_ROUNDS);
    
    // Create the user
    const user = await userAccountModel.createUserAccount({
      player_id: userData.player_id,
      name,
      username: userData.username,
      password_hash,
      preferences: userData.preferences || {},
      raw_data: { player_id: userData.player_id, name }
    });
    
    // Remove sensitive data before returning
    const { password_hash: _, ...userWithoutPassword } = user;
    
    logger.info(`User registered: ${userData.username} (ID: ${userData.player_id})`);
    return userWithoutPassword;
  } catch (error) {
    logger.error(`Error registering user: ${error.message}`);
    throw error;
  }
}

/**
 * Login a user
 * @param {Object} credentials - Login credentials
 * @param {string} credentials.username - Username
 * @param {string} credentials.password - Password
 * @returns {Promise<Object>} Token and user data
 * @throws {Error} If credentials are invalid
 */
async function loginUser(credentials) {
  try {
    // Find user by username (indexed lookup rather than scanning all users)
    const user = await userAccountModel.getUserAccountByUsername(credentials.username);

    if (!user) {
      throw invalidCredentials();
    }

    // Verify password
    const isPasswordValid = await bcrypt.compare(credentials.password, user.password_hash);
    if (!isPasswordValid) {
      throw invalidCredentials();
    }
    
    // Generate JWT token
    const token = jwt.sign(
      { player_id: user.player_id },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRATION, algorithm: JWT_ALGORITHM }
    );
    
    // Remove sensitive data before returning
    const { password_hash, ...userWithoutPassword } = user;
    
    logger.info(`User logged in: ${credentials.username} (ID: ${user.player_id})`);
    return {
      token,
      user: userWithoutPassword
    };
  } catch (error) {
    logger.error(`Error logging in user: ${error.message}`);
    throw error;
  }
}

/**
 * Verify a JWT token
 * @param {string} token - JWT token
 * @returns {Promise<Object>} User data
 * @throws {Error} code INVALID_SESSION: the token is invalid or expired, or its
 *   user is gone. Any other error (the database) says nothing about the token.
 */
async function verifyToken(token) {
  let tokenAccepted = false;
  try {
    // Verify token — pin the algorithm so a token is only accepted if signed
    // with our HMAC secret (rejects `alg: none` and algorithm-confusion tokens).
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
    
    // Get user data
    tokenAccepted = true;
    const user = await userAccountModel.getUserAccountById(decoded.player_id);
    if (!user) {
      const err = new Error('User not found');
      err.code = 'INVALID_SESSION';
      throw err;
    }
    
    // Remove sensitive data before returning
    const { password_hash, ...userWithoutPassword } = user;
    
    return userWithoutPassword;
  } catch (error) {
    if (!tokenAccepted) error.code = 'INVALID_SESSION';
    logger.error(`Error verifying token: ${error.message}`);
    throw error;
  }
}

/**
 * Update user preferences
 * @param {number} player_id - User ID
 * @param {Object} preferences - User preferences
 * @returns {Promise<Object>} Updated user
 * @throws {Error} If user not found
 */
async function updateUserPreferences(player_id, preferences) {
  try {
    // Check if user exists
    const user = await userAccountModel.getUserAccountById(player_id);
    if (!user) {
      throw new Error('User not found');
    }
    
    // Update preferences
    const updatedUser = await userAccountModel.updateUserAccount(player_id, {
      preferences
    });
    
    logger.info(`Updated preferences for user ID: ${player_id}`);
    return updatedUser;
  } catch (error) {
    logger.error(`Error updating user preferences: ${error.message}`);
    throw error;
  }
}

module.exports = {
  registerUser,
  loginUser,
  verifyToken,
  updateUserPreferences
};
