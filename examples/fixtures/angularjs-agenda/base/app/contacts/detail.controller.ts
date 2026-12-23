interface Contact { id: number; name: string }

class ContactDetailController {
  static $inject = ["$uibModal", "$state", "$stateParams", "ContactsService"];
  contact?: Contact;

  constructor(private $uibModal: any, private $state: any, $stateParams: { id: number }, private contacts: any) {
    contacts.get($stateParams.id).then((c: Contact) => { this.contact = c; });
    contacts.notes($stateParams.id);
  }

  confirmDelete(): void {
    this.$uibModal
      .open({ templateUrl: "app/contacts/delete.modal.html", controller: "DeleteContactController", controllerAs: "modal" })
      .result.then(() => this.contacts.remove(this.contact as Contact))
      .then(() => this.$state.go("^"));
  }
}

angular.module("agenda").controller("ContactDetailController", ContactDetailController);
