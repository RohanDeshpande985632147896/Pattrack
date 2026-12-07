/**
 * PATTRACK — REAL INTERACTIVE ROUTE & LIVE TRACKING MAP (MOBILE)
 * ─────────────────────────────────────────────────────────────────────
 * Renders interactive OpenStreetMap + Leaflet map inside WebView with:
 * - Patient Pickup Marker (📍)
 * - Live Ambulance Marker (🚑) updated cleanly without reloading webview
 * - Destination Hospital Marker (🏥)
 * - Real Road Route Polyline when returned by backend routing adapter
 *   (or honest dashed geodesic reference line when routing is unavailable)
 * Zero private API keys embedded in mobile client code.
 */

import React, { useMemo, useRef, useEffect } from 'react';
import { View, Text, StyleSheet, Platform } from 'react-native';

let WebView = null;
try {
  WebView = require('react-native-webview').WebView;
} catch (_) {
  WebView = null;
}

function buildLeafletHtml() {
  return `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  html, body, #map { margin: 0; padding: 0; width: 100%; height: 100%; background: #0f172a; }
</style>
</head>
<body>
<div id="map"></div>
<script>
  var map = L.map('map', { zoomControl: true }).setView([19.076, 72.8777], 13);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);
  var layerGroup = L.layerGroup().addTo(map);

  function pinIcon(emoji, color) {
    return L.divIcon({
      className: 'pt-pin',
      html: '<div style="background:' + color + ';color:#fff;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.45);font-size:14px;">' + emoji + '</div>',
      iconSize: [28, 28],
      iconAnchor: [14, 14]
    });
  }

  window.updateMapData = function(payload) {
    try {
      layerGroup.clearLayers();
      var pts = [];

      if (payload.pickup && payload.pickup.latitude != null && payload.pickup.longitude != null) {
        var pPt = [Number(payload.pickup.latitude), Number(payload.pickup.longitude)];
        pts.push(pPt);
        L.marker(pPt, { icon: pinIcon('📍', '#dc2626') }).bindPopup('Patient Pickup').addTo(layerGroup);
      }
      if (payload.hospital && payload.hospital.latitude != null && payload.hospital.longitude != null) {
        var hPt = [Number(payload.hospital.latitude), Number(payload.hospital.longitude)];
        pts.push(hPt);
        L.marker(hPt, { icon: pinIcon('🏥', '#16a34a') }).bindPopup(payload.hospital.name || 'Hospital').addTo(layerGroup);
      }
      if (payload.ambulance && payload.ambulance.latitude != null && payload.ambulance.longitude != null) {
        var aPt = [Number(payload.ambulance.latitude), Number(payload.ambulance.longitude)];
        pts.push(aPt);
        L.marker(aPt, { icon: pinIcon('🚑', '#2563eb') }).bindPopup('Ambulance Live Location').addTo(layerGroup);
      }

      if (Array.isArray(payload.routeCoords) && payload.routeCoords.length >= 2) {
        L.polyline(payload.routeCoords, {
          color: payload.isRoadRoute ? '#38bdf8' : '#f59e0b',
          weight: payload.isRoadRoute ? 5 : 3,
          dashArray: payload.isRoadRoute ? null : '6,8'
        }).addTo(layerGroup);
        payload.routeCoords.forEach(function(c) { pts.push(c); });
      } else if (payload.pickup && payload.hospital) {
        L.polyline(
          [[Number(payload.pickup.latitude), Number(payload.pickup.longitude)], [Number(payload.hospital.latitude), Number(payload.hospital.longitude)]],
          { color: '#f59e0b', weight: 3, dashArray: '6,8' }
        ).addTo(layerGroup);
      }

      if (pts.length === 1) {
        map.setView(pts[0], 14);
      } else if (pts.length > 1) {
        map.fitBounds(pts, { padding: [28, 28], maxZoom: 15 });
      }
    } catch (e) {}
  };
</script>
</body>
</html>`;
}

export default function EmergencyMapView({ pickup, ambulance, hospital, route, height = 230 }) {
  const webViewRef = useRef(null);
  const html = useMemo(() => buildLeafletHtml(), []);

  const payloadJson = useMemo(() => {
    const data = {
      pickup:
        pickup?.latitude != null && pickup?.longitude != null
          ? { latitude: Number(pickup.latitude), longitude: Number(pickup.longitude) }
          : null,
      ambulance:
        ambulance?.latitude != null && ambulance?.longitude != null
          ? { latitude: Number(ambulance.latitude), longitude: Number(ambulance.longitude) }
          : null,
      hospital:
        hospital?.latitude != null && hospital?.longitude != null
          ? { latitude: Number(hospital.latitude), longitude: Number(hospital.longitude), name: hospital.name }
          : null,
      routeCoords: Array.isArray(route?.coordinates) ? route.coordinates : null,
      isRoadRoute: !!route?.isRoadRoute
    };
    return JSON.stringify(data);
  }, [pickup, ambulance, hospital, route]);

  useEffect(() => {
    if (webViewRef.current) {
      webViewRef.current.injectJavaScript(`if (window.updateMapData) { window.updateMapData(${payloadJson}); } true;`);
    }
  }, [payloadJson]);

  if (!WebView || Platform.OS === 'web') {
    return (
      <View style={[styles.fallbackBox, { height }]}>
        <Text style={styles.fallbackTitle}>LIVE COORDINATE TRACKER</Text>
        <Text style={styles.fallbackLine}>
          📍 Pickup: {pickup?.latitude != null ? `${Number(pickup.latitude).toFixed(5)}, ${Number(pickup.longitude).toFixed(5)}` : 'Unavailable'}
        </Text>
        <Text style={styles.fallbackLine}>
          🚑 Ambulance: {ambulance?.latitude != null ? `${Number(ambulance.latitude).toFixed(5)}, ${Number(ambulance.longitude).toFixed(5)}` : 'Waiting for telemetry'}
        </Text>
        {hospital?.latitude != null && (
          <Text style={styles.fallbackLine}>
            🏥 Hospital: {hospital.name} ({Number(hospital.latitude).toFixed(5)}, {Number(hospital.longitude).toFixed(5)})
          </Text>
        )}
      </View>
    );
  }

  return (
    <View style={[styles.wrapper, { height }]}>
      <WebView
        ref={webViewRef}
        source={{ html }}
        style={styles.webview}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled
        onLoadEnd={() => {
          webViewRef.current?.injectJavaScript(`if (window.updateMapData) { window.updateMapData(${payloadJson}); } true;`);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#0F172A'
  },
  webview: {
    flex: 1,
    backgroundColor: '#0F172A'
  },
  fallbackBox: {
    borderRadius: 12,
    padding: 14,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    justifyContent: 'center'
  },
  fallbackTitle: {
    color: '#38BDF8',
    fontSize: 11,
    fontWeight: '800',
    marginBottom: 8
  },
  fallbackLine: {
    color: '#E2E8F0',
    fontSize: 12,
    marginBottom: 4
  }
});
