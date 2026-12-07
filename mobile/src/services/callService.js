import { Linking, Alert } from 'react-native';

class CallService {
  /**
   * Directly open native phone dialer with telephone number
   */
  async dial(phoneNumber) {
    if (!phoneNumber) {
      Alert.alert('Phone Number Missing', 'No contact phone number is available.');
      return;
    }

    // Clean phone number
    const cleaned = String(phoneNumber).replace(/[^\d+]/g, '');
    const url = `tel:${cleaned}`;

    try {
      const supported = await Linking.canOpenURL(url);
      if (supported) {
        await Linking.openURL(url);
      } else {
        Alert.alert('Cannot Make Call', `Your device does not support telephone dialing for ${cleaned}`);
      }
    } catch (err) {
      console.error('Phone dial error:', err);
      Alert.alert('Calling Error', 'Could not open phone dialer. Please dial ' + cleaned + ' manually.');
    }
  }

  dialAmbulance108() {
    return this.dial('108');
  }

  dialNational112() {
    return this.dial('112');
  }
}

export default new CallService();
