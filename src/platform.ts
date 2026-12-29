import { setTimeout as delay } from 'node:timers/promises';

import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { IrrigationSystemAccessory, type IrrigationDeviceContext } from './accessories/irrigationSystemAccessory.js';
import { ProgramSwitchAccessory, type ProgramSwitchDeviceContext } from './accessories/programSwitchAccessory.js';
import { RainDelayAccessory, type RainDelayDeviceContext } from './accessories/rainDelayAccessory.js';
import { SensorAccessory, type SensorDeviceContext } from './accessories/sensorAccessory.js';
import { WaterLevelAccessory, type WaterLevelDeviceContext } from './accessories/waterLevelAccessory.js';
import { OpenSprinklerClient } from './openSprinklerClient.js';
import { OpenSprinklerMqtt } from './openSprinklerMqtt.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { summarizePrograms } from './types.js';

const RETRY_INTERVAL_MS = 30_000;

export interface MqttConfig {
  enabled: boolean;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  topicPrefix: string;
}

export interface ControllerConfig {
  name: string;
  host: string;
  port?: number;
  /** MD5 hash of the admin password — see OpenSprinklerClientConfig.passwordHash for how to get it. */
  passwordHash: string;
  rainDelay?: { enabled: boolean; defaultHours?: number };
  programSwitches?: boolean;
  sensors?: boolean;
  waterLevel?: boolean;
  mqtt?: MqttConfig;
}

export interface OpenSprinklerPlatformConfig extends PlatformConfig {
  controllers?: ControllerConfig[];
}

/**
 * Main platform constructor — parses config, discovers/registers accessories.
 * One controller config produces one Irrigation System accessory plus
 * whichever optional accessories (rain delay, program switches, sensors,
 * water level) are enabled for it.
 */
export class OpenSprinklerPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories = new Map<string, PlatformAccessory>();
  private readonly discoveredUUIDs: string[] = [];
  private readonly irrigationHandlers: IrrigationSystemAccessory[] = [];
  private readonly rainDelayHandlers: RainDelayAccessory[] = [];
  private readonly sensorHandlers: SensorAccessory[] = [];
  private readonly waterLevelHandlers: WaterLevelAccessory[] = [];
  private readonly mqttClients: OpenSprinklerMqtt[] = [];
  /** Controllers whose accessories aren't fully known yet — nothing of theirs may be removed. */
  private readonly incompleteControllers = new Set<ControllerConfig>();
  private readonly shutdownController = new AbortController();

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.api.on('didFinishLaunching', () => {
      void this.discoverDevices();
    });

    this.api.on('shutdown', () => this.shutdown());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading accessory from cache: %s', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  private getOrCreate(uniqueId: string, displayName: string, existing?: PlatformAccessory): PlatformAccessory {
    const uuid = existing?.UUID ?? this.api.hap.uuid.generate(uniqueId);
    let accessory = existing ?? this.accessories.get(uuid);

    if (accessory) {
      this.log.info('Restoring accessory from cache: %s', displayName);
    } else {
      this.log.info('Adding new accessory: %s', displayName);
      accessory = new this.api.platformAccessory(displayName, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.set(uuid, accessory);
    }

    this.discoveredUUIDs.push(uuid);
    return accessory;
  }

  private async discoverDevices(): Promise<void> {
    const config = this.config as OpenSprinklerPlatformConfig;
    const controllers = config.controllers ?? [];

    if (controllers.length === 0) {
      this.log.warn('No OpenSprinkler controllers configured.');
    }

    for (const controllerConfig of controllers) {
      this.incompleteControllers.add(controllerConfig);
    }
    for (const accessory of this.accessories.values()) {
      this.rejectCommandsUntilSetUp(accessory);
    }
    // Accessories of controllers no longer in the config can go right away.
    this.removeStaleAccessories();

    // In parallel, so a controller that is offline doesn't hold up the others.
    await Promise.all(controllers.map(async (controllerConfig) => {
      try {
        await this.setUpController(controllerConfig);
        this.incompleteControllers.delete(controllerConfig);
        this.removeStaleAccessories();
      } catch (err) {
        if (this.shutdownController.signal.aborted) {
          return;
        }
        // Failed requests are retried inside setUpController; this is the
        // backstop for anything retrying can't fix (e.g. OpenSprinklerClient's
        // passwordHash format check) — without it, a single misconfigured
        // controller becomes an unhandled rejection that crashes the whole
        // plugin instead of just skipping that controller. The controller
        // stays incomplete, so its accessories are kept.
        this.log.error('Failed to set up OpenSprinkler controller "%s": %s', controllerConfig.name, (err as Error).message);
      }
    }));
  }

  /**
   * Unregistering an accessory makes HomeKit forget its room and automations,
   * so only do it once its controller has actually told us what exists.
   */
  private removeStaleAccessories(): void {
    const incompleteIds = new Set([...this.incompleteControllers].map((cfg) => cfg.host));
    for (const [uuid, accessory] of this.accessories) {
      const controllerId = (accessory.context.device as { controllerId?: string } | undefined)?.controllerId;
      const undecided = controllerId === undefined ? incompleteIds.size > 0 : incompleteIds.has(controllerId);
      if (undecided || this.discoveredUUIDs.includes(uuid)) {
        continue;
      }
      this.log.info('Removing stale accessory: %s', accessory.displayName);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.delete(uuid);
    }
  }

  /**
   * A cached accessory without handlers accepts commands and does nothing, so
   * Home would show a valve as on while no water runs. Fail those commands
   * instead; the accessory classes replace these handlers with the real ones.
   */
  private rejectCommandsUntilSetUp(accessory: PlatformAccessory): void {
    const { On, Active, SetDuration } = this.Characteristic;
    for (const service of accessory.services) {
      for (const characteristic of [On, Active, SetDuration]) {
        if (service.testCharacteristic(characteristic)) {
          service.getCharacteristic(characteristic).onSet(() => {
            throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
          });
        }
      }
    }
  }

  /** Repeats a request until the controller gives a usable answer. Only rejects on shutdown. */
  private async retryUntilAnswered<T>(description: string, request: () => Promise<T>): Promise<T> {
    const { signal } = this.shutdownController;
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = await request();
        signal.throwIfAborted();
        if (attempt > 1) {
          this.log.info('Succeeded after %d attempts: %s', attempt, description);
        }
        return answer;
      } catch (err) {
        signal.throwIfAborted();
        const message = (err as Error).message;
        if (attempt === 1) {
          this.log.error('Failed to %s: %s. Retrying every %d seconds.', description, message, RETRY_INTERVAL_MS / 1000);
        } else {
          this.log.debug('Failed to %s (attempt %d): %s', description, attempt, message);
        }
      }
      await delay(RETRY_INTERVAL_MS, undefined, { signal });
    }
  }

  private async setUpController(cfg: ControllerConfig): Promise<void> {
    const client = new OpenSprinklerClient({ host: cfg.host, port: cfg.port, passwordHash: cfg.passwordHash });
    const controllerId = cfg.host;

    let mqttClient: OpenSprinklerMqtt | undefined;
    if (cfg.mqtt?.enabled) {
      mqttClient = new OpenSprinklerMqtt(
        {
          host: cfg.mqtt.host ?? cfg.host,
          port: cfg.mqtt.port,
          username: cfg.mqtt.username,
          password: cfg.mqtt.password,
          topicPrefix: cfg.mqtt.topicPrefix,
        },
        this.log,
      );
      mqttClient.connect();
      this.mqttClients.push(mqttClient);
    }

    const stations = await this.retryUntilAnswered(`reach OpenSprinkler controller "${cfg.name}" at ${cfg.host}`, async () => {
      const [data, stationAttribs] = await Promise.all([client.getData(), client.getStationAttribs()]);
      return IrrigationSystemAccessory.buildStationList(data.stations.snames, stationAttribs.stn_dis);
    });

    const irrigationAccessory = this.getOrCreate(`${controllerId}-irrigation`, cfg.name);
    const existingDurations = (irrigationAccessory.context.device as IrrigationDeviceContext | undefined)?.valveDurations;
    irrigationAccessory.context.device = {
      controllerId, host: cfg.host, stations, valveDurations: existingDurations,
    } satisfies IrrigationDeviceContext;
    this.api.updatePlatformAccessories([irrigationAccessory]);
    this.irrigationHandlers.push(new IrrigationSystemAccessory(this, irrigationAccessory, client, mqttClient));

    if (cfg.rainDelay?.enabled) {
      const rdAccessory = this.getOrCreate(`${controllerId}-raindelay`, `${cfg.name} Rain Delay`);
      rdAccessory.context.device = {
        controllerId, defaultHours: cfg.rainDelay.defaultHours ?? 24,
      } satisfies RainDelayDeviceContext;
      this.api.updatePlatformAccessories([rdAccessory]);
      this.rainDelayHandlers.push(new RainDelayAccessory(this, rdAccessory, client, mqttClient));
    }

    if (cfg.waterLevel) {
      const wAccessory = this.getOrCreate(`${controllerId}-waterlevel`, `${cfg.name} Water Level`);
      wAccessory.context.device = { controllerId } satisfies WaterLevelDeviceContext;
      this.api.updatePlatformAccessories([wAccessory]);
      this.waterLevelHandlers.push(new WaterLevelAccessory(this, wAccessory, client, mqttClient));
    }
    await Promise.all([
      cfg.programSwitches ? this.setUpProgramSwitches(cfg, controllerId, client, mqttClient) : undefined,
      cfg.sensors ? this.setUpSensors(cfg, controllerId, client, mqttClient) : undefined,
    ]);
  }

  private async setUpProgramSwitches(
    cfg: ControllerConfig, controllerId: string, client: OpenSprinklerClient, mqttClient?: OpenSprinklerMqtt,
  ): Promise<void> {
    const programs = await this.retryUntilAnswered(
      `read programs from "${cfg.name}"`,
      async () => summarizePrograms(await client.getPrograms()),
    );
    // Every defined program gets a switch, regardless of its own
    // auto-schedule "enabled" flag — that flag only controls whether the
    // program runs on its own schedule, not whether it's a valid manual
    // trigger target. A seasonally-paused program should still be
    // runnable on demand from HomeKit.
    //
    // Switches are matched by program name: a pid is only a position, and
    // shifts when an earlier program is deleted. Looking at the cached name
    // also finds switches from before 0.1.5, whose UUID came from the pid.
    const cached = [...this.accessories.values()].filter((accessory) => {
      const device = accessory.context.device as Partial<ProgramSwitchDeviceContext> | undefined;
      return device?.controllerId === controllerId && device.pid !== undefined;
    });
    const nameCounts = new Map<string, number>();
    for (const program of programs) {
      const occurrence = (nameCounts.get(program.name) ?? 0) + 1;
      nameCounts.set(program.name, occurrence);
      if (occurrence === 2) {
        this.log.warn('"%s" has several programs named "%s". Their switches will not work until each has its own name.', cfg.name, program.name);
      }
      const matchIndex = cached.findIndex((accessory) => (accessory.context.device as ProgramSwitchDeviceContext).name === program.name);
      const existing = matchIndex === -1 ? undefined : cached.splice(matchIndex, 1)[0];
      const uniqueId = `${controllerId}-program-${JSON.stringify([program.name, occurrence])}`;
      const pAccessory = this.getOrCreate(uniqueId, `${cfg.name} ${program.name}`, existing);
      pAccessory.context.device = {
        controllerId, pid: program.pid, name: program.name,
      } satisfies ProgramSwitchDeviceContext;
      this.api.updatePlatformAccessories([pAccessory]);
      new ProgramSwitchAccessory(this, pAccessory, client, mqttClient);
    }
  }

  private async setUpSensors(
    cfg: ControllerConfig, controllerId: string, client: OpenSprinklerClient, mqttClient?: OpenSprinklerMqtt,
  ): Promise<void> {
    const options = await this.retryUntilAnswered(`read sensor options from "${cfg.name}"`, async () => {
      const answer = await client.getOptions();
      // An error reply ({"result":N}) or non-JSON body must not read as "no sensors configured".
      if (!answer || typeof answer !== 'object' || 'result' in answer) {
        throw new Error('unexpected answer from the controller');
      }
      return answer;
    });
    for (const index of [1, 2] as const) {
      const sensorType = index === 1 ? options.sn1t : options.sn2t;
      if (sensorType !== 1 && sensorType !== 3) {
        continue;
      }
      const name = `${cfg.name} Sensor ${index}`;
      const sAccessory = this.getOrCreate(`${controllerId}-sensor${index}`, name);
      sAccessory.context.device = {
        controllerId, index, name, sensorType,
      } satisfies SensorDeviceContext;
      this.api.updatePlatformAccessories([sAccessory]);
      this.sensorHandlers.push(new SensorAccessory(this, sAccessory, client, mqttClient));
    }
  }

  private shutdown(): void {
    this.shutdownController.abort();
    for (const mqttClient of this.mqttClients) {
      mqttClient.disconnect();
    }
    for (const handler of this.irrigationHandlers) {
      handler.destroy();
    }
    for (const handler of this.rainDelayHandlers) {
      handler.destroy();
    }
    for (const handler of this.sensorHandlers) {
      handler.destroy();
    }
    for (const handler of this.waterLevelHandlers) {
      handler.destroy();
    }
  }
}
