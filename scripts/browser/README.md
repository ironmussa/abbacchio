# Browser Test

A simple HTML page to test sending logs to Abbacchio from the browser.

## Usage

1. Start the Abbacchio API server:

   ```bash
   bun run dev
   ```

2. Open `index.html` in your browser, or serve it:

   ```bash
   npx serve scripts/browser
   # Then open http://localhost:3000
   ```

3. Configure the connection settings:
   - **API URL**: The Abbacchio server endpoint (default: `http://localhost:4000/api/logs`)
   - **Channel**: The channel name for your logs

4. Send logs using:
   - **Send Single Log**: Send one log with current settings
   - **Send Batch**: Send multiple logs with configurable count and delay
   - **Preset buttons**: Quick presets for common log scenarios

## Features

- Full Pino-compatible log format (level, time, name, msg, etc.)
- Customizable log levels and extra fields
- Batch sending with configurable delay
- Preset log scenarios (user login, API request, error, performance)

## CORS Note

If you're running the HTML file directly from the filesystem (`file://`), you may encounter CORS issues. Either:

- Serve the file with a local server (`npx serve`)
- Configure your Abbacchio API to allow CORS from all origins during development
