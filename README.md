# Torn Dashboard Server

## Overview
The Torn Dashboard Server is a backend application designed to interact with the Torn API, manage user and faction data, and provide authentication services. It supports periodic data pulling from the Torn API, storing and updating data in a database, and handling user authentication and preferences.

## Features
- **User Management**: CRUD operations for user data.
- **Authentication**: User registration, login, and JWT token management.
- **Faction Management**: CRUD operations for faction data.
- **Faction War Tracking**: Manage and track faction wars.
- **Data Pulling**: Periodically fetches data from the Torn API and updates the database.
- **Background Services**: Polling-service and faction-tracker-service for automatic data collection.
- **Security**: Implements Helmet for HTTP header security, CORS protection, and response compression.
## Technologies Used
- **Express**: Web server framework.
- **Knex**: SQL query builder for database operations.
- **SQLite3**: Database for development and testing.
- **PostgreSQL**: Database for production.
- **Axios**: HTTP client for API requests.
- **Bcrypt**: Password hashing.
- **Jsonwebtoken**: JWT token management.
- **Node-cache**: Caching.
- **Node-fetch**: HTTP requests.

## Services
The application includes several background services:

- **Polling Service**: Automatically fetches updates from the Torn API on a scheduled basis, ensuring data is fresh without requiring manual updates.
- **Faction Tracker Service**: Monitors faction activities and wars, keeping the database updated with the latest faction information.

These services run in the background when the server is started and do not require additional configuration.

## Setup Instructions

### Prerequisites
- Node.js **>= 20.17.0** and npm (declared in `package.json` `engines`; sqlite3@6
  sets the floor). We deliberately do not set `engine-strict` — npm warns rather
  than fails on an older Node, and CI (20.x/22.x) is the enforcement gate.
- PostgreSQL for production environment

### Installation
1. Clone the repository:
   ```bash
   git clone <repository-url>
   cd torn-dashboard-server
   ```

2. Install dependencies:
   ```bash
   npm install
   ```
   On a server, `npm ci --omit=dev` is enough. It includes `sqlite3`, which the
   server needs in production as well: API keys, cached Torn data and the faction
   tracker are stored in SQLite, next to the PostgreSQL database.
   `npm audit` lists `tar` 7 under `sqlite3`. Don't force `tar` 8 with an override:
   it no longer unpacks synchronously, which breaks sqlite3's build from source on
   macOS and Windows. sqlite3 uses `tar` only on the source archive it ships.

3. Set up the database:
   - For development and testing, SQLite is used by default.
   - For production, set the `DATABASE_URL` environment variable to your PostgreSQL connection string.

4. Run database migrations:
   ```bash
   npm run migrate
   ```

   API keys, cached Torn data and the faction tracker live in a separate SQLite
   file (`data/torn-dashboard.db`, or `DB_PATH`). The server creates its tables
   at startup; `node scripts/init-all-db.js` does the same by hand. The tracker
   keeps one hour of member lists per faction.

5. Seed the database (if necessary):
   ```bash
   npm run seed
   ```

### Running the Server
- **Development**: 
  ```bash
  npm run dev
  ```
- **Production**:
  ```bash
  npm start
  ```

### API request bodies
Body-carrying requests (`POST`/`PUT`/`PATCH`) must send a parseable body (JSON or
URL-encoded). A request whose body can't be parsed — missing/unsupported
`Content-Type`, no body at all, or malformed JSON — is rejected with
**`400 {"error": "malformed or missing request body"}`**. One uniform convention
(we do not split 400 vs 415 on `Content-Type`), so no route 500s on an unparsed
body. See `middleware/require-parsed-body.js`.

### Error responses
Every error — from a route, a middleware, the 404 handler, or an unexpected
throw — is returned in **one** envelope, so clients branch on a stable
machine-readable `code` rather than on prose:

```json
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "factionId: expected a positive integer", "field": "factionId" } }
```

`field` is present only for `VALIDATION_ERROR`. Successful responses use
`{ "success": true, ... }`.

| `code`             | HTTP | When |
|--------------------|------|------|
| `VALIDATION_ERROR` | 400  | Bad/missing body, params, or query (incl. an unparsable body). |
| `UNAUTHENTICATED`  | 401  | Missing/invalid session, or bad login credentials. |
| `FORBIDDEN`        | 403  | Authenticated but not allowed (e.g. cross-site request). |
| `NOT_FOUND`        | 404  | No such resource or route. |
| `RATE_LIMITED`     | 429  | Inbound rate limit exceeded. |
| `TORN_API_ERROR`   | 502  | Upstream Torn API failure (sanitised). |
| `INTERNAL`         | 500  | Unexpected server error. |

On a **5xx** the `message` is a fixed generic string and the body **never**
carries the raw internal error detail (DB/crypto text) — the underlying error is
logged server-side only. Not-found is signalled by a typed error `code` from the
model/handler layer, never by matching error-message prose. Handlers and
middleware raise errors by `throw`ing / `next()`-ing an `AppError`
(`middleware/errors.js`); the central `errorHandler` is the only place that
writes an error body.

### CSRF protection
Auth rides an httpOnly `session_token` cookie the browser attaches automatically,
so state-changing `/api` requests (`POST`/`PUT`/`DELETE`) are verified to have
originated from the app itself. The cookie is `sameSite: 'strict'`; on top of that,
`middleware/csrf.js` checks the browser-set **`Sec-Fetch-Site`** header
(`same-origin`/`none` pass, `same-site`/`cross-site` are rejected `403`) with an
**`Origin`** allowlist fallback (`CORS_ORIGIN`). A request carrying **neither**
header is a non-browser client (a CSRF attack always carries one), so it passes —
server-to-server callers are unaffected. Because the check uses request metadata,
**the web UI needs no CSRF token wiring**. Safe methods (`GET`/`HEAD`/`OPTIONS`)
are never blocked.

### Running Tests
- Run all tests:
  ```bash
  npm test
  ```
- Run tests with coverage:
  ```bash
  npm run test:coverage
  ```
- Run the integration tests:
  ```bash
  TEST_DB_NAME=torn_dashboard_test npm run test:integration
  ```
  They use a real Postgres and **drop all tables in that database**, so its name has to
  contain `test`. Host, port and login come from `TEST_DB_HOST`, `TEST_DB_PORT`,
  `TEST_DB_USER` and `TEST_DB_PASSWORD`. Requests to the real Torn are only sent with
  `RUN_API_TESTS=true` and your key in `TORN_API_KEY`. Whatever is not set up is skipped,
  with the reason.

## Environment Variables
- `NODE_ENV`: Set to `development`, `test`, or `production`.
- `PORT`: Port number for the server to listen on (defaults to 3000 if not specified). If the port is in use, the server stops with exit code 1.
- `DATABASE_URL`: PostgreSQL connection string for production.
- `JWT_SECRET`: Secret key for JWT token signing.
- `TORN_API_KEY`: API key for accessing the Torn API.
- `CORS_ORIGIN`: Allowed origins for CORS (can be a comma-separated list).

## API Documentation

Every answer is `{ "success": true, ... }` or the error envelope described above.
"Session" means the `session_token` cookie that login sets (24 hours, httpOnly);
the token is not part of any answer.

### Authentication Endpoints

#### Register
- **Method**: POST
- **URL**: `/api/auth/register`
- **Request Body**:
  ```json
  {
    "username": "neo",
    "password": "securepassword",
    "player_id": 12345,
    "name": "Neo"
  }
  ```
  `player_id` is your Torn player ID. `name` may be left out; the username is used then.
- **Response**: `201` with `user`. Registering does not log you in.
- **Errors**: `400` when the player already has an account or the username is taken
- **Authentication**: None required

#### Login
- **Method**: POST
- **URL**: `/api/auth/login`
- **Request Body**: `{ "username": "neo", "password": "securepassword" }`
- **Response**: `user`, and the session cookie
- **Authentication**: None required

#### Logout
- **Method**: POST
- **URL**: `/api/auth/logout`
- **Request Body**: `{}` (JSON, may be empty but not missing)
- **Response**: `message`; the session cookie is cleared
- **Authentication**: None required

#### Get Profile
- **Method**: GET
- **URL**: `/api/auth/profile`
- **Response**: `user` with `player_id`, `username`, `name`, `preferences`
- **Authentication**: Session required

### API Keys Management

Keys are stored encrypted, and no answer contains a key's value. All of these
need a session and only see your own keys; another user's key is `404`.

| Method | URL | Body | Answer |
|--------|-----|------|--------|
| GET | `/api/keys` | | `keys`: all your keys, `active` is 0 for one that is switched off |
| GET | `/api/keys/:id` | | `key` |
| POST | `/api/keys` | `{ "key_name": "main", "key_value": "16 letters or digits" }`, optional `"active": false` | `201`, `key` |
| PUT | `/api/keys/:id` | any of `key_name`, `key_value`, `active` | `key` |
| DELETE | `/api/keys/:id` | | `message` |
| POST | `/api/keys/:id/verify` | `{}` | `valid`: asks Torn whether the key works; `400` for a key that is switched off |

### Data Endpoints

The answer is in `data`. Without an active Torn API key it is `403`.

#### Get Your Own Data
- **Method**: GET
- **URL**: `/api/data/user`
- **Query**: `selections` (default `profile,bars,cooldowns`), `bypass=true` to skip the cache
- **Authentication**: Session required

#### Get Faction Data
- **Method**: GET
- **URL**: `/api/data/faction/:factionId`
- **Query**: `selections` (default `basic`), `bypass=true` to skip the cache
- **Response**: JSON object with faction data from Torn API
- **Private data**: everything except `basic` (so `stats`) is fetched with your own
  active API key and cached for you only; without a key the answer is `403 FORBIDDEN`
- **Authentication**: JWT token required

#### Get Torn Data
- **Method**: GET
- **URL**: `/api/data/torn`
- **Query**: `selections` (default `items,stats`), `bypass=true` to skip the cache
- **Authentication**: Session required

### Faction Tracker Endpoints

All need a session.

| Method | URL | Body or query | Answer |
|--------|-----|---------------|--------|
| GET | `/api/faction-tracker/factions` | | `factions` that are tracked |
| POST | `/api/faction-tracker/track` | `{ "factionId": 12345 }`, optional `targetFactionId`, `pollingInterval` (ms, at least 30000) | `message` |
| POST | `/api/faction-tracker/stop` | `{ "factionId": 12345 }` | `message` |
| GET | `/api/faction-tracker/faction/:factionId` | | `faction`, `404` before the first poll |
| GET | `/api/faction-tracker/faction/:factionId/members` | | `members` |
| GET | `/api/faction-tracker/faction/:factionId/opponents` | | `opponents` |
| GET | `/api/faction-tracker/faction/:factionId/wars/active` | | `wars` |
| GET | `/api/faction-tracker/faction/:factionId/wars/history` | `limit` (1 to 100, default 10) | `wars` |
| GET | `/api/faction-tracker/war/:warId/:warType` | `warType`: `territory`, `raid` or `ranked` | `war` |

## Deployment

### Production Environment Setup

1. **Server Requirements**:
   - Ubuntu 20.04 LTS or newer
   - Node.js 20.17 or newer (see `engines` in package.json)
   - PostgreSQL 13 or newer
   - Nginx for reverse proxy

2. **Initial Server Setup**:
   ```bash
   # Update system packages
   sudo apt update && sudo apt upgrade -y
   
   # Install Node.js and npm
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt install -y nodejs
   
   # Install PostgreSQL
   sudo apt install -y postgresql postgresql-contrib
   
   # Install Nginx
   sudo apt install -y nginx
   
   # Install PM2 globally
   sudo npm install -g pm2
   ```

### Database Migration Steps

1. **Create PostgreSQL Database**:
   ```bash
   sudo -u postgres psql
   
   CREATE DATABASE torn_dashboard;
   CREATE USER torn_user WITH ENCRYPTED PASSWORD 'your_password';
   GRANT ALL PRIVILEGES ON DATABASE torn_dashboard TO torn_user;
   \q
   ```

2. **Set Up Environment Variables**:
   Create a `.env` file in your project root with production settings:
   ```
   NODE_ENV=production
   PORT=3000
   DATABASE_URL=postgresql://torn_user:your_password@localhost:5432/torn_dashboard
   JWT_SECRET=your_very_secure_jwt_secret
   TORN_API_KEY=your_torn_api_key
   CORS_ORIGIN=https://your-frontend-domain.com
   ```

3. **Run Migrations**:
   ```bash
   # Install dependencies
   npm ci --production
   
   # Run migrations
   NODE_ENV=production npm run migrate
   ```

### Process Management (PM2)

1. **Start Application with PM2**:
   ```bash
   pm2 start npm --name "torn-dashboard" -- start
   ```

2. **Configure PM2 to Start on Boot**:
   ```bash
   pm2 startup
   # Follow the instructions output by PM2
   
   # Save current PM2 configuration
   pm2 save
   ```

3. **Common PM2 Commands**:
   ```bash
   # Check application status
   pm2 status
   
   # View logs
   pm2 logs torn-dashboard
   
   # Restart application
   pm2 restart torn-dashboard
   
   # Stop application
   pm2 stop torn-dashboard
   ```

### Nginx Reverse Proxy Setup

1. **Create Nginx Configuration**:
   ```bash
   sudo nano /etc/nginx/sites-available/torn-dashboard
   ```
   
   Add the following configuration:
   ```nginx
   server {
       listen 80;
       server_name your-domain.com;
   
       location / {
           proxy_pass http://localhost:3000;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection 'upgrade';
           proxy_set_header Host $host;
           proxy_cache_bypass $http_upgrade;
       }
   }
   ```

2. **Enable the Site and Restart Nginx**:
   ```bash
   sudo ln -s /etc/nginx/sites-available/torn-dashboard /etc/nginx/sites-enabled/
   sudo nginx -t  # Test the configuration
   sudo systemctl restart nginx
   ```

3. **Set Up SSL with Certbot (Let's Encrypt)**:
   ```bash
   sudo apt install -y certbot python3-certbot-nginx
   sudo certbot --nginx -d your-domain.com
   ```

## Troubleshooting

### Database Connection Issues

1. **Connection Refused**:
   - Verify PostgreSQL is running: `sudo systemctl status postgresql`
   - Check connection string in `.env` file
   - Ensure database user has correct permissions
   - Check firewall settings: `sudo ufw status`

2. **Migrations Failing**:
   - Ensure your database is empty before initial migration
   - Run with verbose flag for detailed errors: `npm run migrate -- --verbose`
   - Check PostgreSQL logs: `sudo tail -f /var/log/postgresql/postgresql-<version>-main.log`

### Authentication Problems

1. **Cannot Register New Users**:
   - Check if email already exists in the database
   - Ensure all required fields are provided in registration request
   - Verify email format is valid

2. **JWT Token Issues**:
   - Ensure `JWT_SECRET` is properly set in environment variables
   - Check token expiration time (default is 24 hours)
   - Verify that token is included in Authorization header as `Bearer <token>`

3. **Login Failures**:
   - Verify email and password combination
   - Check if user account is active/not suspended
   - Look for database connection issues

### API Rate Limiting Issues

1. **Torn API Rate Limits**:
   - Default rate limit is 100 requests per minute per API key
   - Use multiple API keys for higher throughput
   - Implement staggered requests in high-demand scenarios
   - Check rate limit headers in Torn API responses

2. **Application Rate Limiting**:
   - Default rate limit is 100 requests per minute per IP
   - Adjust in `api/index.js` if needed for specific use cases

### Environment Setup Problems

1. **Missing Environment Variables**:
   - Ensure all required variables are defined in `.env` file
   - Check that the `.env` file is in the root directory
   - Verify that environment variables are loaded correctly

2. **Node Version Compatibility**:
   - Ensure you're using Node.js 16.x or newer
   - Check for deprecation warnings in logs
   - Verify package compatibility with `npm ls`

### Known Limitations

1. **Data Freshness**:
   - Torn API data is cached for up to 5 minutes
   - Some endpoints have longer cache periods (faction data: 15 minutes)
   - Polling service minimum interval is 5 minutes to avoid rate limiting

2. **API Key Permissions**:
   - Some endpoints require specific API key permissions in Torn
   - Check that your API key has the necessary scopes
   - Use dedicated API keys for specific purposes (e.g., one for player data, one for faction data)

3. **Database Performance**:
   - Indexes may need optimization for large datasets
   - Consider database connection pooling for high traffic
   - Monitor query performance in production

## Contributing
Contributions are welcome! Please fork the repository and submit a pull request.

## License
This project is licensed under the MIT License. 