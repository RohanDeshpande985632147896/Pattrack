import * as Location from 'expo-location';

class LocationService {
  /**
   * Request foreground location permissions from the user
   */
  async requestPermission() {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      return status === 'granted';
    } catch (err) {
      console.warn('Error requesting location permission:', err);
      return false;
    }
  }

  /**
   * Check if location services (GPS) are enabled on the device
   */
  async isLocationServicesEnabled() {
    try {
      return await Location.hasServicesEnabledAsync();
    } catch (err) {
      console.warn('Error checking location services:', err);
      return false;
    }
  }

  /**
   * Get fresh, high-accuracy GPS coordinates for SOS or driver tracking
   */
  async getCurrentLocation() {
    try {
      const isServicesEnabled = await this.isLocationServicesEnabled();
      if (!isServicesEnabled) {
        throw new Error('Device GPS / Location Services are turned OFF. Please enable location in system settings.');
      }

      const hasPermission = await this.requestPermission();
      if (!hasPermission) {
        throw new Error('Location permission was denied. Pattrack requires GPS location to dispatch emergency ambulances.');
      }

      // Request fresh high-accuracy position
      const location = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Highest,
        timeInterval: 2000,
        distanceInterval: 1
      });

      return {
        latitude: location.coords.latitude,
        longitude: location.coords.longitude,
        accuracy: location.coords.accuracy,
        heading: location.coords.heading,
        speed: location.coords.speed,
        timestamp: new Date(location.timestamp).toISOString()
      };
    } catch (err) {
      console.error('Error acquiring GPS location:', err);
      // Fallback: Attempt last known location if fresh fix times out, but flag it
      try {
        const lastKnown = await Location.getLastKnownPositionAsync();
        if (lastKnown) {
          return {
            latitude: lastKnown.coords.latitude,
            longitude: lastKnown.coords.longitude,
            accuracy: lastKnown.coords.accuracy,
            heading: lastKnown.coords.heading,
            speed: lastKnown.coords.speed,
            timestamp: new Date(lastKnown.timestamp).toISOString(),
            isLastKnown: true
          };
        }
      } catch (fallbackErr) {
        // Fallback failed
      }
      throw err;
    }
  }

  /**
   * Start watching location periodically (used by drivers while online)
   */
  async watchLocation(callback, intervalMs = 4000) {
    try {
      const hasPermission = await this.requestPermission();
      if (!hasPermission) return null;

      const subscription = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: intervalMs,
          distanceInterval: 5
        },
        (loc) => {
          callback({
            latitude: loc.coords.latitude,
            longitude: loc.coords.longitude,
            accuracy: loc.coords.accuracy,
            heading: loc.coords.heading,
            speed: loc.coords.speed,
            timestamp: new Date(loc.timestamp).toISOString()
          });
        }
      );
      return subscription;
    } catch (err) {
      console.warn('Watch location error:', err);
      return null;
    }
  }
}

export default new LocationService();
