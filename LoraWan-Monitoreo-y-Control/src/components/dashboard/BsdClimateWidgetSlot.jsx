import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Thermometer } from 'lucide-react';
import { pushAppActivityLog } from '../../utils/appActivityLog';
import { sendDownlink } from '../../services/api';
import { getDownlinkSendOptionsForDevice } from '../../services/deviceTemplates';
import {
  WT201_CLIMATE_ENABLE_HEX,
  climateControlIsDisabled,
  encodeWt201ClimateSetpoint,
  normalizeClimateRule,
  normalizeClimateTemps,
  readClimateModeFromTelemetry,
  readClimateNumber,
} from '../../utils/wt201ClimateDownlink';

function downlinkErrorMessage(err) {
  return err?.response?.data?.errMsg || err?.response?.data?.error || err?.message || 'Error al enviar downlink';
}

function modeLabel(mode) {
  if (mode === 'heat') return 'Caliente';
  if (mode === 'cool') return 'Frío';
  if (mode === 'auto') return 'Auto';
  return '—';
}

/**
 * Vista del control de clima. El switch solo elige el modo; el botón de grados envía el downlink.
 */
export function ClimateWidgetView({
  mode,
  temps,
  selectedTemp,
  roomTemp,
  targetTemp,
  reportedMode,
  busyTemp,
  statusText,
  disabled,
  onModeChange,
  onTempClick,
}) {
  const heat = mode === 'heat';
  return (
    <div className={`bsd-climate-body${heat ? ' bsd-climate-body--heat' : ' bsd-climate-body--cool'}`}>
      <div className="bsd-climate-readout">
        <span>
          Ambiente <strong>{roomTemp == null ? '—' : `${roomTemp} °C`}</strong>
        </span>
        <span>
          Consigna <strong>{targetTemp == null ? '—' : `${targetTemp} °C`}</strong>
        </span>
        <span>
          Equipo <strong>{modeLabel(reportedMode)}</strong>
        </span>
      </div>

      <div className="bsd-climate-mode" role="group" aria-label="Modo de clima">
        <span className={!heat ? 'is-active' : ''}>Frío</span>
        <button
          type="button"
          className={`bsd-climate-switch${heat ? ' is-heat' : ''}`}
          role="switch"
          aria-checked={heat}
          aria-label={heat ? 'Modo caliente' : 'Modo frío'}
          disabled={disabled || busyTemp != null}
          onClick={() => onModeChange(heat ? 'cool' : 'heat')}
        >
          <span className="bsd-climate-switch__knob" />
        </button>
        <span className={heat ? 'is-active' : ''}>Caliente</span>
      </div>

      <div className="bsd-climate-temps" role="group" aria-label="Temperatura de consigna">
        {temps.map((temp) => {
          const active = selectedTemp === temp;
          const sending = busyTemp === temp;
          return (
            <button
              key={temp}
              type="button"
              className={`bsd-climate-temp${active ? ' is-active' : ''}${sending ? ' is-sending' : ''}`}
              disabled={disabled || busyTemp != null}
              aria-pressed={active}
              onClick={() => onTempClick(temp)}
            >
              {sending ? '…' : `${temp}°`}
            </button>
          );
        })}
      </div>

      {statusText ? <p className="bsd-climate-status">{statusText}</p> : null}
    </div>
  );
}

export default function BsdClimateWidgetSlot({
  slotId,
  variant,
  device,
  controlDeviceId,
  canSendLnsCommands,
  dk,
  widgetConfigs,
  resolveWidgetBoundDeviceId,
  telemetryLivePropsForPanelWidget,
  liveProps,
  panelDevices,
  credentials,
  token,
  isDemo = false,
  expandTelemetryLive,
  wTitle,
  wTitleStyle,
  mergeShell,
  dashWidgetChrome,
  openDashWidgetEdit,
}) {
  const targetDeviceId =
    variant === 'device' && device?.deviceId
      ? String(device.deviceId)
      : variant === 'panel'
        ? resolveWidgetBoundDeviceId(slotId)
        : controlDeviceId;

  const telemetry = useMemo(() => {
    const raw = variant === 'panel' ? telemetryLivePropsForPanelWidget(slotId) : liveProps;
    return expandTelemetryLive ? expandTelemetryLive(raw) : raw || {};
  }, [variant, liveProps, telemetryLivePropsForPanelWidget, slotId, expandTelemetryLive]);

  const temps = useMemo(
    () => normalizeClimateTemps(widgetConfigs[dk(slotId)]?.data?.climateTemps),
    [widgetConfigs, dk, slotId]
  );
  const climateRule = useMemo(
    () => normalizeClimateRule(widgetConfigs[dk(slotId)]?.data?.climateRule),
    [widgetConfigs, dk, slotId]
  );

  const reportedMode = readClimateModeFromTelemetry(telemetry);
  const roomTemp = readClimateNumber(telemetry, 'temperature');
  const targetTemp = readClimateNumber(telemetry, 'target_temperature');

  const [mode, setMode] = useState(() => (reportedMode === 'heat' ? 'heat' : 'cool'));
  const [modeTouched, setModeTouched] = useState(false);
  const [selectedTemp, setSelectedTemp] = useState(null);
  const [busyTemp, setBusyTemp] = useState(null);
  const [statusText, setStatusText] = useState('');

  useEffect(() => {
    if (modeTouched) return;
    if (reportedMode === 'heat' || reportedMode === 'cool') setMode(reportedMode);
  }, [reportedMode, modeTouched]);

  useEffect(() => {
    if (targetTemp == null) return;
    const rounded = Math.round(targetTemp);
    if (temps.includes(rounded)) setSelectedTemp(rounded);
  }, [targetTemp, temps]);

  const handleModeChange = useCallback((next) => {
    setModeTouched(true);
    setMode(next);
    setStatusText(next === 'heat' ? 'Modo caliente. Elige los grados.' : 'Modo frío. Elige los grados.');
  }, []);

  const handleTempClick = useCallback(
    async (temp) => {
      const hex = encodeWt201ClimateSetpoint(mode, temp);
      if (!hex) return;
      setSelectedTemp(temp);
      if (isDemo) {
        setStatusText(`Demo: ${modeLabel(mode)} · ${temp} °C`);
        return;
      }
      if (!canSendLnsCommands || !targetDeviceId) {
        setStatusText('Inicia sesión y vincula un dispositivo para enviar el comando.');
        return;
      }
      const row =
        variant === 'device' && device
          ? device
          : (panelDevices || []).find((d) => String(d.deviceId) === String(targetDeviceId));
      const dlOpts = getDownlinkSendOptionsForDevice(targetDeviceId, row);
      setBusyTemp(temp);
      setStatusText(`Enviando ${modeLabel(mode)} · ${temp} °C…`);
      try {
        if (climateControlIsDisabled(telemetry)) {
          await sendDownlink(targetDeviceId, WT201_CLIMATE_ENABLE_HEX, credentials, token, dlOpts);
        }
        await sendDownlink(targetDeviceId, hex, credentials, token, dlOpts);
        setStatusText(`Enviado: ${modeLabel(mode)} · ${temp} °C`);
        pushAppActivityLog({
          level: 'info',
          tag: 'Clima',
          message: `${modeLabel(mode)} · ${temp} °C · ${targetDeviceId}`,
          detail: hex,
        });
      } catch (err) {
        const deferred = err.response?.data?.deferred;
        const message = deferred
          ? `Encolado para el próximo uplink: ${modeLabel(mode)} · ${temp} °C`
          : downlinkErrorMessage(err);
        setStatusText(message);
        pushAppActivityLog({
          level: deferred ? 'info' : 'warn',
          tag: 'Clima',
          message: deferred ? `Encolado · ${targetDeviceId}` : `Intento · ${targetDeviceId}`,
          detail: err.response?.data?.errMsg || err.response?.data?.error || err.message,
        });
        if (!deferred) window.alert(message);
      } finally {
        setBusyTemp(null);
      }
    },
    [
      mode,
      isDemo,
      canSendLnsCommands,
      targetDeviceId,
      variant,
      device,
      panelDevices,
      telemetry,
      credentials,
      token,
    ]
  );

  const disabled = isDemo ? false : !canSendLnsCommands || !targetDeviceId;

  return (
    <div {...mergeShell(slotId, 'widget bsd-control-widget bsd-widget-editable bsd-climate-widget')}>
      {dashWidgetChrome(slotId, (e) => {
        e.stopPropagation();
        openDashWidgetEdit(slotId, () => ({
          id: 0,
          name: 'Control de clima',
          value: targetTemp ?? 0,
          unit: '°C',
          icon: '🌡️',
          threshold: 30,
          propertyKey: `__bsd_${slotId}`,
          sourceDeviceId: 'dashboard',
        }));
      })}
      <div className="widget-header">
        <div className="widget-title" style={wTitleStyle(slotId)}>
          <Thermometer size={18} className="bsd-lucide-glow" strokeWidth={2} /> {wTitle(slotId, 'Control de clima')}
        </div>
      </div>
      <ClimateWidgetView
        mode={mode}
        temps={temps}
        selectedTemp={selectedTemp}
        roomTemp={roomTemp}
        targetTemp={targetTemp}
        reportedMode={reportedMode}
        busyTemp={busyTemp}
        statusText={
          statusText ||
          (isDemo
            ? 'Cuenta demo: los botones no envían comandos reales.'
            : !canSendLnsCommands
              ? 'Inicia sesión para enviar comandos LoRaWAN.'
              : !targetDeviceId
                ? 'Vincula un dispositivo a este widget.'
                : climateRule.enabled
                  ? `Regla activa: a ${climateRule.coolAtOrAbove} °C o más pasa a frío hasta ${climateRule.coolTargetTemp} °C; a ${climateRule.heatAtOrBelow} °C o menos pasa a caliente hasta ${climateRule.heatTargetTemp} °C.`
                  : 'Elige Frío o Caliente y pulsa los grados.')
        }
        disabled={disabled}
        onModeChange={handleModeChange}
        onTempClick={handleTempClick}
      />
    </div>
  );
}
