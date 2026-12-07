import { Linking, Platform } from 'react-native';

class NavigationService {
  /**
   * Open native Google Maps turn-by-turn navigation to specified coordinates
   */
  async openNavigation(latitude, longitude, destinationName = 'Destination') {
    if (!latitude || !longitude) {
      console.warn('Invalid coordinates for navigation');
      return;
    }

    const lat = encodeURIComponent(latitude);
    const lng = encodeURIComponent(longitude);
    const label = encodeURIComponent(destinationName);

    let url;
    if (Platform.OS === 'android') {
      // Native Android Google Maps turn-by-turn navigation intent
      url = `google.navigation:q=${lat},${lng}&mode=d`;
    } else {
      // iOS / Web Google Maps navigation URL
      url = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
    }

    try {
      const supported = await Linking.canOpenURL(url);
      if (supported) {
        await Linking.openURL(url);
      } else {
        // Universal web browser fallback
        const webUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
        await Linking.openURL(webUrl);
      }
    } catch (err) {
      console.error('Error opening Google Maps navigation:', err);
      // Fallback
      const fallbackUrl = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
      await Linking.openURL(fallbackUrl).catch(() => {});
    }
  }
}

export default new NavigationService();
