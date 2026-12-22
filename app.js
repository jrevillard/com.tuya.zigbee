'use strict';

const Homey = require('homey');
const { patchSdkStackCapture } = require('./lib/sdk-leak-stack-capture.js');
const { patchDefaultResponse } = require('./lib/sdk-leak-default-response.js');
const PATCHES = require('./lib/patch-config.js');

class tuyazigbee extends Homey.App {

	async onInit() {
		this.log('Tuya Zigbee app is running...');

		// Work around the Apps SDK v3 retaining a ~1 KB stack trace for every request the
		// platform never answers, and stop answering unsolicited attribute reports with a default
		// response. Together they cut the outgoing frame rate by ~86 %, which is what the leak
		// scales with.
		//
		// The mode is a runtime setting (`sdk_leak_patch_mode`) so the two workarounds can be
		// switched on the hub without reinstalling the app.
		//
		// See PATCHES_SDK_LEAK.md and
		// https://github.com/athombv/homey-apps-sdk-issues/issues/503
		const mode = await this.readPatchMode();
		const patches = PATCHES.resolve(mode);
		this.log(`patch mode: ${mode}`);
		this.log(`patched SDK clients: ${patchSdkStackCapture(this.homey, patches.stackCapture)}`);
		this.log(`patched Endpoint prototypes: ${patchDefaultResponse({ enabled: patches.defaultResponse })}`);

		// Register the action card for christmas lights
		this.homey.flow.getActionCard('start_effect')
		.registerRunListener(async (args, state) => {
			this.log("Christmas Lights Action Card Triggered");
			await args.christmas_lights_device.StartEffect(args);
			return true
		});

		// Register the action card for setting window open status
		this.homey.flow.getActionCard('window_open_status_set')
		.registerRunListener(async ({ device, window_open_status }) => {
			this.log("Window is open Action Card Triggered");
			await device.setWindowOpen(window_open_status);
		});

		// Register the condition card for checking if the window is open
		this.homey.flow.getConditionCard('window_open_status_get')
		.registerRunListener(async ({ device }) => {
			this.log("Window is open Condition Card Triggered");
			return device.getWindowOpen();
		});

	}

	/**
	 * Reads the runtime switch for the two leak workarounds.
	 * The setting is optional: if it cannot be read, both workarounds stay enabled.
	 *
	 * @returns {Promise<string>} off | stack | default | all
	 */
	async readPatchMode() {
		try {
			return (await this.homey.settings.get('sdk_leak_patch_mode')) || 'all';
		} catch (err) {
			this.log(`patch mode unreadable (${err && err.message}), falling back to 'all'`);
			return 'all';
		}
	}

}

module.exports = tuyazigbee;