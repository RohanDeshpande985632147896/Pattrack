import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';

const BROWSER_GOOGLE_MAPS_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
let googleMapsLoaderPromise = null;

function loadGoogleMapsJs(apiKey) {
  if (typeof window === 'undefined' || !apiKey) {
    return Promise.reject(new Error('No browser Google Maps API key configured.'));
  }
  if (window.google?.maps?.Map) {
    return Promise.resolve(window.google.maps);
  }
  if (googleMapsLoaderPromise) return googleMapsLoaderPromise;

  googleMapsLoaderPromise = new Promise((resolve, reject) => {
    window.gm_authFailure = () => {
      reject(new Error('Google Maps JS authentication failed for VITE_GOOGLE_MAPS_API_KEY.'));
    };
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&v=weekly`;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.google?.maps?.Map) {
        resolve(window.google.maps);
      } else {
        reject(new Error('Google Maps script loaded without google.maps.Map.'));
      }
    };
    script.onerror = () => reject(new Error('Network error loading Google Maps JS API.'));
    document.head.appendChild(script);
  });

  return googleMapsLoaderPromise;
}

function createBadgeIcon(emoji, bg) {
  return L.divIcon({
    className: 'pattrack-map-pin',
    html: `<div style="background:${bg};color:#fff;width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.5);font-size:15px;">${emoji}</div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });
}

function buildGoogleMapsLinks({ pickup, hospital, ambulance }) {
  const pickupCoords =
    pickup?.latitude != null && pickup?.longitude != null
      ? `${Number(pickup.latitude).toFixed(6)},${Number(pickup.longitude).toFixed(6)}`
      : null;
  const hospitalCoords =
    hospital?.latitude != null && hospital?.longitude != null
      ? `${Number(hospital.latitude).toFixed(6)},${Number(hospital.longitude).toFixed(6)}`
      : null;
  const ambCoords =
    ambulance?.latitude != null && ambulance?.longitude != null
      ? `${Number(ambulance.latitude).toFixed(6)},${Number(ambulance.longitude).toFixed(6)}`
      : null;

  const routeOrigin = ambCoords || pickupCoords;
  const routeUrl =
    routeOrigin && hospitalCoords
      ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(routeOrigin)}&destination=${encodeURIComponent(hospitalCoords)}&travelmode=driving`
      : pickupCoords
      ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pickupCoords)}`
      : null;

  const pickupUrl = pickupCoords
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pickupCoords)}`
    : null;

  return { routeUrl, pickupUrl };
}

export default function RouteMap({ pickup, hospital, ambulance, routeGeometry, breadcrumbs = [], officeCenter = null }) {
  const containerRef = useRef(null);
  const leafletMapRef = useRef(null);
  const leafletGroupRef = useRef(null);
  const googleMapRef = useRef(null);
  const googleOverlaysRef = useRef([]);

  const [mapEngine, setMapEngine] = useState(BROWSER_GOOGLE_MAPS_KEY ? 'loading_google' : 'leaflet_osm');
  const [mapNote, setMapNote] = useState(
    BROWSER_GOOGLE_MAPS_KEY
      ? 'Initializing Google Maps JS API...'
      : 'Map tiles: OpenStreetMap (VITE_GOOGLE_MAPS_API_KEY not configured for browser Google Maps JS)'
  );

  // Determine whether Google Maps JS loads cleanly or fall back to Leaflet + OSM
  useEffect(() => {
    let active = true;
    if (!BROWSER_GOOGLE_MAPS_KEY) {
      setMapEngine('leaflet_osm');
      return undefined;
    }

    loadGoogleMapsJs(BROWSER_GOOGLE_MAPS_KEY)
      .then(() => {
        if (active) {
          setMapEngine('google');
          setMapNote('Interactive Map: Google Maps JavaScript API');
        }
      })
      .catch((err) => {
        if (active) {
          setMapEngine('leaflet_osm');
          setMapNote(`OpenStreetMap fallback (${err.message})`);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  // Initialize selected map engine
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;

    const defaultLat = Number(officeCenter?.latitude || pickup?.latitude || 19.2403);
    const defaultLng = Number(officeCenter?.longitude || pickup?.longitude || 73.1305);

    if (mapEngine === 'google' && window.google?.maps?.Map) {
      if (leafletMapRef.current) {
        leafletMapRef.current.remove();
        leafletMapRef.current = null;
        leafletGroupRef.current = null;
      }
      googleMapRef.current = new window.google.maps.Map(el, {
        center: { lat: defaultLat, lng: defaultLng },
        zoom: 13,
        mapTypeControl: true,
        streetViewControl: false
      });
      return () => {
        googleOverlaysRef.current.forEach((ov) => ov.setMap(null));
        googleOverlaysRef.current = [];
        googleMapRef.current = null;
      };
    }

    if (mapEngine === 'leaflet_osm' && !leafletMapRef.current) {
      const map = L.map(el).setView([defaultLat, defaultLng], 12);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors'
      }).addTo(map);
      leafletMapRef.current = map;
      leafletGroupRef.current = L.layerGroup().addTo(map);
      return () => {
        map.remove();
        leafletMapRef.current = null;
        leafletGroupRef.current = null;
      };
    }

    return undefined;
  }, [mapEngine, officeCenter?.latitude, officeCenter?.longitude]);

  // Render real pickup, hospital, live ambulance, route geometry & GPS breadcrumbs
  useEffect(() => {
    const coords = routeGeometry?.coordinates;
    const trail = (Array.isArray(breadcrumbs) ? breadcrumbs : [])
      .filter((b) => b?.latitude != null && b?.longitude != null)
      .map((b) => [Number(b.latitude), Number(b.longitude)]);

    if (mapEngine === 'google' && googleMapRef.current && window.google?.maps) {
      const gmaps = window.google.maps;
      const map = googleMapRef.current;
      googleOverlaysRef.current.forEach((ov) => ov.setMap(null));
      googleOverlaysRef.current = [];

      const bounds = new gmaps.LatLngBounds();
      let pointCount = 0;

      const addPin = (lat, lng, title, label, color) => {
        const pos = { lat: Number(lat), lng: Number(lng) };
        const marker = new gmaps.Marker({
          position: pos,
          map,
          title,
          label: { text: label, color: '#ffffff', fontWeight: 'bold' },
          icon: {
            path: gmaps.SymbolPath.CIRCLE,
            scale: 11,
            fillColor: color,
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 2
          }
        });
        googleOverlaysRef.current.push(marker);
        bounds.extend(pos);
        pointCount += 1;
      };

      if (pickup?.latitude != null && pickup?.longitude != null) {
        addPin(pickup.latitude, pickup.longitude, `Patient Pickup: ${pickup.address || ''}`, 'P', '#dc2626');
      }
      if (hospital?.latitude != null && hospital?.longitude != null) {
        addPin(hospital.latitude, hospital.longitude, `Hospital: ${hospital.name || ''}`, 'H', '#16a34a');
      }
      if (ambulance?.latitude != null && ambulance?.longitude != null) {
        addPin(ambulance.latitude, ambulance.longitude, 'Live Ambulance GPS', 'A', '#2563eb');
      }

      if (Array.isArray(coords) && coords.length >= 2) {
        const path = coords.map(([lat, lng]) => {
          const p = { lat: Number(lat), lng: Number(lng) };
          bounds.extend(p);
          pointCount += 1;
          return p;
        });
        const poly = new gmaps.Polyline({ path, strokeColor: '#0ea5e9', strokeWeight: 5, strokeOpacity: 0.9, map });
        googleOverlaysRef.current.push(poly);
      } else if (pickup?.latitude && hospital?.latitude) {
        const poly = new gmaps.Polyline({
          path: [
            { lat: Number(pickup.latitude), lng: Number(pickup.longitude) },
            { lat: Number(hospital.latitude), lng: Number(hospital.longitude) }
          ],
          strokeColor: '#f59e0b',
          strokeWeight: 3,
          strokeOpacity: 0.85,
          map
        });
        googleOverlaysRef.current.push(poly);
      }

      if (trail.length >= 2) {
        const trailPath = trail.map(([lat, lng]) => ({ lat, lng }));
        const trailPoly = new gmaps.Polyline({
          path: trailPath,
          strokeColor: '#818cf8',
          strokeWeight: 3,
          strokeOpacity: 0.8,
          map
        });
        googleOverlaysRef.current.push(trailPoly);
      }

      if (pointCount > 0) {
        map.fitBounds(bounds, 40);
      }
      return;
    }

    const map = leafletMapRef.current;
    const group = leafletGroupRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const boundsPoints = [];

    if (pickup?.latitude != null && pickup?.longitude != null) {
      const pt = [Number(pickup.latitude), Number(pickup.longitude)];
      boundsPoints.push(pt);
      L.marker(pt, { icon: createBadgeIcon('P', '#dc2626') })
        .bindPopup(`<b>Patient Pickup</b><br/>${pickup.address || ''}`)
        .addTo(group);
    }

    if (hospital?.latitude != null && hospital?.longitude != null) {
      const pt = [Number(hospital.latitude), Number(hospital.longitude)];
      boundsPoints.push(pt);
      L.marker(pt, { icon: createBadgeIcon('H', '#16a34a') })
        .bindPopup(`<b>Hospital Destination</b><br/>${hospital.name || ''}`)
        .addTo(group);
    }

    if (ambulance?.latitude != null && ambulance?.longitude != null) {
      const pt = [Number(ambulance.latitude), Number(ambulance.longitude)];
      boundsPoints.push(pt);
      L.marker(pt, { icon: createBadgeIcon('A', '#2563eb') })
        .bindPopup('<b>Live Ambulance Telemetry</b>')
        .addTo(group);
    }

    if (Array.isArray(coords) && coords.length >= 2) {
      L.polyline(coords, { color: '#38bdf8', weight: 5, opacity: 0.9 }).addTo(group);
      coords.forEach((c) => boundsPoints.push(c));
    } else if (pickup?.latitude && hospital?.latitude) {
      L.polyline(
        [
          [Number(pickup.latitude), Number(pickup.longitude)],
          [Number(hospital.latitude), Number(hospital.longitude)]
        ],
        { color: '#f59e0b', weight: 3, dashArray: '6,8' }
      ).addTo(group);
    }

    if (trail.length >= 2) {
      L.polyline(trail, { color: '#818cf8', weight: 3, dashArray: '3,5', opacity: 0.85 }).addTo(group);
    }

    if (boundsPoints.length > 0) {
      map.fitBounds(boundsPoints, { padding: [32, 32], maxZoom: 15 });
    }
  }, [mapEngine, pickup, hospital, ambulance, routeGeometry, breadcrumbs]);

  const { routeUrl, pickupUrl } = buildGoogleMapsLinks({ pickup, hospital, ambulance });

  return (
    <div className="map-wrapper">
      <div ref={containerRef} className="map-container" />
      <div className="map-footer row-between" style={{ flexWrap: 'wrap', marginTop: 6, gap: 8 }}>
        <span className="field-hint" style={{ margin: 0 }}>{mapNote}</span>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {pickupUrl && (
            <a href={pickupUrl} target="_blank" rel="noopener noreferrer" className="btn secondary map-ext-link">
              Open Pickup in Google Maps
            </a>
          )}
          {routeUrl && (
            <a href={routeUrl} target="_blank" rel="noopener noreferrer" className="btn map-ext-link">
              Open Route in Google Maps
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
